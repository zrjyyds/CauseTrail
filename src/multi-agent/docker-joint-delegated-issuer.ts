import { createHash, createPrivateKey, createPublicKey, verify, type KeyObject } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { validateCodingV2Request, signFormalCodingV2, type CodingV2Request } from './coding-authorization-v2.js'
import { parseTokenTrialGrant, type TokenTrialGrant } from './trial-token-contract.js'
import type { TrialTask } from './real-model-coding-trial-v1.js'
import type { ControllerInstallation, ControllerRunBinding, ControllerRunContract } from './controller-installation.js'
import type { ControllerRunSecurityScope, ControllerDailyRuntime } from './controller-reuse-readiness.js'
import type { WindowsLinuxDockerWorkerDeployment } from '../execution/windows-linux-docker-bridge.js'
import type { ValidatorReadOnlyAssetManifest } from './validator-trusted-execution.js'
import { createDockerTTLDevelopmentRunner } from './real-model-coding-trial-task.js'
import { selfTestTaskGrantSchema, type DockerJointAdmissionSelfTestGrant } from './docker-joint-admission-self-test.js'
import { DOCKER_JOINT_CODING_BUDGET } from './docker-joint-time-limits.js'
import { runAutomationSchema } from './docker-joint-run-policy.js'

const sha = z.string().regex(/^[a-f0-9]{64}$/), id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
const fileNames = ['task.json', 'token-grant.json', 'scope.json', 'binding.json', 'run-contract.json', 'security.json',
  'runtime.json', 'worker.json', 'validator-assets.json', 'tool-policy.json', 'budget.json'] as const
const filePins = z.object(Object.fromEntries(fileNames.map(name => [name, sha])) as Record<typeof fileNames[number], typeof sha>).strict()
export const delegatedTaskGrantSchema = z.object({ schema: z.literal('causetrail.docker-joint.task-grant.v1'),
  purpose: z.literal('DOCKER_JOINT_TASK_DELEGATION_V1'), environment: z.literal('PRODUCTION'),
  approvalId: z.string().regex(/^[a-f0-9]{32}$/), keyId: z.string().regex(/^maintenance-[A-Za-z0-9-]+$/),
  hostId: z.string().regex(/^[a-f0-9]{32}$/), grantId: z.string().uuid(), taskId: id, runId: id, installationDigest: sha,
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), maximumUses: z.literal(1), decision: z.literal('APPROVE'),
  derivation: z.literal('ONE_EXACT_DOCKER_ADMISSION_FROM_PINNED_TASK_V1'), pins: filePins,
  issuer: z.object({ keyId: id, publicKeySpki: z.string().max(4096), publicKeySha256: sha }).strict(),
  automation: runAutomationSchema.optional(),
}).strict()
export type DockerJointDelegatedTaskGrant = Readonly<z.infer<typeof delegatedTaskGrantSchema>>
export type DockerJointTaskBundle = Readonly<{
  taskGrant: DockerJointDelegatedTaskGrant; taskGrantDigest: string; installation: ControllerInstallation;
  task: TrialTask; tokenGrant: TokenTrialGrant; runRoot: string; scope: Record<string, unknown>; scopeBytes: string;
  runGrantDigest: string; binding: ControllerRunBinding; contract: ControllerRunContract;
  security: ControllerRunSecurityScope; runtime: ControllerDailyRuntime; workerDeployment: WindowsLinuxDockerWorkerDeployment;
  validatorAssetManifest: ValidatorReadOnlyAssetManifest; testManifestDigest: string; toolPolicy: unknown; budget: unknown;
  reviewerKeyId: string; reviewerPublicKeySpki: string
}>

export function verifyDockerJointTaskGrantSignature(envelope: unknown, policy: Readonly<{
  keyId: string; hostId: string; publicKey: { modulus: string; exponent: string }; publicKeySha256: string;
  issuer: DockerJointDelegatedTaskGrant['issuer']
}>, now = Date.now()): DockerJointDelegatedTaskGrant {
  return delegatedTaskGrantSchema.parse(verifyTaskSignature(envelope, policy, now))
}

export function verifyDockerJointAdmissionSelfTestTaskGrantSignature(envelope: unknown,
  policy: Parameters<typeof verifyDockerJointTaskGrantSignature>[1], now = Date.now()): DockerJointAdmissionSelfTestGrant {
  return selfTestTaskGrantSchema.parse(verifyTaskSignature(envelope, policy, now))
}

function verifyTaskSignature(envelope: unknown, policy: Parameters<typeof verifyDockerJointTaskGrantSignature>[1], now: number) {
  const value = z.object({ schema: z.literal('causetrail.maintenance.grant.v1'), payloadBase64: z.string().max(131072),
    signatureBase64: z.string().max(16384) }).strict().parse(envelope)
  const payload = Buffer.from(value.payloadBase64, 'base64'), signature = Buffer.from(value.signatureBase64, 'base64')
  const keyBytes = Buffer.from('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + policy.publicKey.modulus + '\n' + policy.publicKey.exponent)
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  if (payload.toString('base64') !== value.payloadBase64 || signature.toString('base64') !== value.signatureBase64
    || payload.length > 65536 || hash(keyBytes) !== policy.publicKeySha256
    || Buffer.from(policy.publicKey.modulus, 'base64').length < 384) throw new Error('DOCKER_JOINT_TASK_RSA_ENCODING_OR_PIN_REJECTED')
  const publicKey = createPublicKey({ key: { kty: 'RSA', n: Buffer.from(policy.publicKey.modulus, 'base64').toString('base64url'),
    e: Buffer.from(policy.publicKey.exponent, 'base64').toString('base64url') }, format: 'jwk' })
  if (!verify('sha256', payload, publicKey, signature)) throw new Error('DOCKER_JOINT_TASK_RSA_SIGNATURE_REJECTED')
  const grant = z.union([delegatedTaskGrantSchema, selfTestTaskGrantSchema]).parse(JSON.parse(payload.toString('utf8')))
  if (grant.keyId !== policy.keyId || grant.hostId !== policy.hostId || canonicalJson(grant.issuer) !== canonicalJson(policy.issuer)
    || Date.parse(grant.issuedAt) > now || Date.parse(grant.expiresAt) <= now
    || Date.parse(grant.issuedAt) >= Date.parse(grant.expiresAt)) throw new Error('DOCKER_JOINT_TASK_RSA_SCOPE_OR_EXPIRY_REJECTED')
  const issuer = createPublicKey(grant.issuer.publicKeySpki)
  if (issuer.asymmetricKeyType !== 'ed25519' || hash(issuer.export({ type: 'spki', format: 'der' })) !== grant.issuer.publicKeySha256) {
    throw new Error('DOCKER_JOINT_TASK_ED_ISSUER_PIN_REJECTED')
  }
  return grant
}

/** Shared data-only checks. Only a fixed installed getter can turn these bytes
 * into LIVE authority; caller supplied JSON is never an authority source. */
export function inspectDockerJointDelegatedTaskBundle(bundle: DockerJointTaskBundle, now = Date.now()): void {
  const grant = delegatedTaskGrantSchema.parse(bundle.taskGrant), task = bundle.task
  const values: Record<typeof fileNames[number], unknown> = { 'task.json': task, 'token-grant.json': bundle.tokenGrant,
    'scope.json': bundle.scope, 'binding.json': bundle.binding, 'run-contract.json': bundle.contract,
    'security.json': bundle.security, 'runtime.json': bundle.runtime, 'worker.json': bundle.workerDeployment,
    'validator-assets.json': bundle.validatorAssetManifest, 'tool-policy.json': bundle.toolPolicy, 'budget.json': bundle.budget }
  for (const name of fileNames) if (sha256Canonical(values[name]) !== grant.pins[name]) throw new Error('DOCKER_JOINT_TASK_PIN_MISMATCH:' + name)
  const token = parseTokenTrialGrant(bundle.tokenGrant, task, now), scope = bundle.scope
  if (grant.automation) {
    const a = grant.automation
    if (a.taskId !== task.taskId || a.runId !== task.runId
      || a.initialSha256 !== createHash('sha256').update(task.initialSource).digest('hex')
      || a.runnerSha256 !== task.runnerSha256 || a.testManifestDigest !== bundle.testManifestDigest
      || a.imageId !== bundle.workerDeployment.accessContract?.imageId
      || token.limits.maxRunTokens !== 221056 || token.limits.maxSupervisorRequests !== 3
      || token.limits.maxExecutorRequests !== 8 || token.limits.maxRunDurationMs !== 2700000
      || token.limits.maxAutomaticRetries !== 0 || token.extensionAuthority.extensible !== false) {
      throw new Error('DOCKER_JOINT_AUTOMATION_POLICY_BINDING_REJECTED')
    }
  }
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    for (const name of ['providerId', 'model', 'endpoint'] as const) {
      if (bundle.security.agents[role][name] !== token.roles[role][name]) throw new Error('DOCKER_JOINT_TASK_PROVIDER_BINDING_REJECTED')
    }
  }
  if (sha256Canonical(bundle.installation) !== grant.installationDigest || bundle.binding.installationDigest !== grant.installationDigest
    || grant.taskId !== task.taskId || grant.runId !== task.runId || grant.grantId !== token.grantId
    || bundle.binding.taskDigest !== sha256Canonical(task) || bundle.binding.taskId !== task.taskId || bundle.binding.runId !== task.runId
    || bundle.contract.bindingDigest !== sha256Canonical(bundle.binding) || bundle.contract.tokenGrantDigest !== sha256Canonical(token)
    || bundle.runRoot !== bundle.binding.runRoot || bundle.security.paths.workspaceRoot !== path.join(bundle.runRoot, 'workspace')
    || task.sourcePath !== path.join(bundle.security.paths.workspaceRoot, 'src/ttl-cache.ts')
    || task.runnerPath !== path.join(bundle.security.paths.workspaceRoot, 'check.mjs')
    || bundle.scopeBytes !== canonicalJson(scope) || bundle.runGrantDigest !== sha256Canonical(scope)
    || bundle.security.bindingDigest !== sha256Canonical(bundle.binding) || bundle.security.tokenGrantDigest !== sha256Canonical(token)
    || bundle.security.toolPolicyDigest !== sha256Canonical(bundle.toolPolicy) || bundle.security.budgetDigest !== sha256Canonical(bundle.budget)
    || canonicalJson(bundle.budget) !== canonicalJson(token.limits)
    || bundle.runtime.workerDeploymentDigest !== sha256Canonical(bundle.workerDeployment)
    || bundle.security.sandbox.imageDigest !== bundle.workerDeployment.accessContract?.imageId
    || bundle.validatorAssetManifest.installationDigest !== grant.installationDigest
    || sha256Canonical(bundle.workerDeployment.validatorAssets?.files) !== sha256Canonical(bundle.validatorAssetManifest.files)
    || scope.installationDigest !== grant.installationDigest || scope.taskId !== task.taskId || scope.runId !== task.runId
    || scope.grantId !== grant.grantId || scope.bindingDigest !== sha256Canonical(bundle.binding)
    || scope.contractDigest !== sha256Canonical(bundle.contract) || scope.securityScopeDigest !== sha256Canonical(bundle.security)
    || scope.runtimeDigest !== sha256Canonical(bundle.runtime) || scope.workerDeploymentDigest !== sha256Canonical(bundle.workerDeployment)
    || scope.tokenGrantDigest !== sha256Canonical(token) || scope.validatorAssetManifestDigest !== sha256Canonical(bundle.validatorAssetManifest)
    || scope.testManifestDigest !== bundle.testManifestDigest || bundle.runtime.dockerAccess !== 'USER_SOCKET'
    || bundle.workerDeployment.dockerAccess !== 'USER_SOCKET' || bundle.workerDeployment.validatorAssets?.manifestDigest !== scope.validatorAssetManifestDigest
    || bundle.reviewerKeyId !== grant.issuer.keyId || bundle.reviewerPublicKeySpki !== grant.issuer.publicKeySpki
    || Date.parse(grant.issuedAt) > now || Date.parse(grant.issuedAt) < Date.parse(token.issuedAt)
    || Date.parse(grant.expiresAt) <= now || Date.parse(token.expiresAt) < Date.parse(grant.expiresAt)) {
    throw new Error('DOCKER_JOINT_TASK_BUNDLE_BINDING_REJECTED')
  }
}

/** Fixed delegated rule: one TTL source candidate, fixed runner/tool budget,
 * approved image/tests and scope. This does not approve the candidate's quality. */
export function inspectDockerJointDelegatedAdmission(bundle: DockerJointTaskBundle, options: Readonly<{
  admission: unknown; candidateSource: string; proposal: unknown
}>, now = new Date()): CodingV2Request {
  inspectDockerJointDelegatedTaskBundle(bundle, now.getTime())
  const request = validateCodingV2Request(options.admission, now), scope = request.scope, formal = request.formal
  const candidate = Buffer.from(options.candidateSource), image = bundle.security.sandbox.imageDigest
  const proposal = z.object({ plan: z.object({ revision: z.literal(1) }).passthrough() }).passthrough().parse(options.proposal)
  const node = bundle.installation.files.filter(file => path.basename(file.path).toLowerCase() === 'node.exe')
  const preload = bundle.installation.files.find(file => file.path === 'coding-v2-network-guard.mjs')
  const optionsSha = createHash('sha256').update('--import=' + pathToFileURL(path.join(bundle.installation.root, 'coding-v2-network-guard.mjs')).href).digest('hex')
  const runner = createDockerTTLDevelopmentRunner()
  // The installed Controller enforces the actual remaining active Run budget.
  // The protected issuer independently limits its delegation to signed caps
  // and absolute parent validity; ordinary budget journals are not authority.
  const duration = scope.budget.maxDurationMs
  const approvedBudget = { ...DOCKER_JOINT_CODING_BUDGET, maxDurationMs: duration }
  if (request.purpose !== 'DOCKER_JOINT_E2E_V1' || formal?.executionMode !== 'DOCKER_JOINT_E2E_V1' || !formal.docker
    || scope.taskId !== bundle.task.taskId || scope.runId !== bundle.task.runId
    || scope.workspace.root !== bundle.security.paths.workspaceRoot || scope.planDigest !== sha256Canonical(proposal.plan)
    || node.length !== 1 || scope.command.program !== path.join(bundle.installation.root, node[0]!.path)
    || !preload || scope.command.programSha256 !== node[0]!.sha256 || scope.command.nodeOptionsSha256 !== optionsSha || scope.command.preloadSha256 !== preload.sha256
    || formal.runnerSha256 !== bundle.task.runnerSha256
    || formal.taskId !== bundle.task.taskId || formal.runId !== bundle.task.runId || formal.attemptId !== bundle.task.runId + '-attempt-B'
    || createHash('sha256').update(runner).digest('hex') !== bundle.task.runnerSha256
    || formal.snapshotSha256 !== sha256Canonical({ 'src/ttl-cache.ts': options.candidateSource, 'check.mjs': runner })
    || scope.planRevision !== 1 || canonicalJson(scope.budget) !== canonicalJson(approvedBudget)
    || duration > Math.min(DOCKER_JOINT_CODING_BUDGET.maxDurationMs, bundle.tokenGrant.limits.maxRunDurationMs)
    || candidate.length < 1 || candidate.length > 65536 || createHash('sha256').update(candidate).digest('hex') !== formal.candidateSha256
    || formal.docker.installationDigest !== bundle.taskGrant.installationDigest || formal.docker.runGrantDigest !== bundle.runGrantDigest
    || formal.docker.workerDeploymentDigest !== bundle.taskGrant.pins['worker.json'] || formal.docker.imageId !== image
    || formal.docker.testManifestDigest !== bundle.testManifestDigest || scope.command.runnerSha256 !== bundle.task.runnerSha256
    || scope.command.args[0] !== 'check.mjs' || scope.command.cwd !== '.' || scope.command.timeoutMs !== 5000
    || scope.command.maxOutputBytes !== 32768 || scope.files.length !== 2 || canonicalJson([...scope.tools].sort()) !== canonicalJson(['read_file', 'run_command', 'write_file'])
    || !scope.files.some(file => file.path === 'src/ttl-cache.ts' && file.access === 'WRITE'
      && file.sha256 === createHash('sha256').update(bundle.task.initialSource).digest('hex'))
    || !scope.files.some(file => file.path === 'check.mjs' && file.access === 'READ' && file.sha256 === bundle.task.runnerSha256)
    || Date.parse(request.createdAt) < Math.max(Date.parse(bundle.taskGrant.issuedAt), Date.parse(bundle.tokenGrant.issuedAt))
    || Date.parse(request.expiresAt) > Math.min(Date.parse(bundle.taskGrant.expiresAt), Date.parse(bundle.tokenGrant.expiresAt))) {
    throw new Error('DOCKER_JOINT_TASK_DERIVATION_REJECTED')
  }
  return request
}

/** Used only by the installed protected issuer. No private key is initialized or
 * provisioned here; deployment custody and caller identity are separate guards. */
export function signDockerJointDelegatedAdmission(bundle: DockerJointTaskBundle, options: Parameters<typeof inspectDockerJointDelegatedAdmission>[1],
  privateKey: KeyObject | string | Buffer, now = new Date()) {
  const request = inspectDockerJointDelegatedAdmission(bundle, options, now)
  const key = typeof privateKey === 'string' || Buffer.isBuffer(privateKey) ? createPrivateKey(privateKey) : privateKey
  const publicKey = createPublicKey(key), hash = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
  if (key.asymmetricKeyType !== 'ed25519' || hash !== bundle.taskGrant.issuer.publicKeySha256) throw new Error('DOCKER_JOINT_TASK_PRIVATE_KEY_PIN_REJECTED')
  return signFormalCodingV2(request, bundle.reviewerKeyId, key, 'RSA_TASK_DELEGATED_ONE_EXACT_DOCKER_ADMISSION', now)
}
