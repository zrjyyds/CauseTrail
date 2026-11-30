import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha256Canonical as canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CURRENT_USER_TRUST, sha } from '../src/multi-agent/current-user-authority.js'
import { loadRunInput, versionInventory, type RunInputManifest, type VersionPackage } from '../src/multi-agent/current-user-run-input.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { FORMAL_TOKEN_LIMITS } from '../src/multi-agent/trial-token-contract.js'
import { createDockerTTLDevelopmentRunner, TTL_DEFECTIVE_STARTER, TTL_REQUIREMENTS } from '../src/multi-agent/real-model-coding-trial-task.js'
import { prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { createGenericTSDevelopmentRunner, prepareDockerGenericTSValidatorAssets, type GenericTSProject } from '../src/multi-agent/generic-ts-validator.js'
import { candidateContentSha } from '../src/multi-agent/real-model-coding-trial-v1.js'

export const testSid = 'S-1-5-21-1129238343-2084924112-3802484063-1002'
export function runInputFixture(generic?: { project: GenericTSProject; initialFiles: Record<string, string>; compiler: string; objective: string; executorCompatibility?: boolean }) {
  const parent = process.env.CAUSETRAIL_RUN_INPUT_TEST_ROOT ?? tmpdir(); mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(path.join(parent, 'run-input-test-')), localAppData = path.join(root, 'local')
  const versionId = generic?.executorCompatibility ? 'user-p2-3-exec-test' : 'test-only-version'
  const installationRoot = path.join(localAppData, 'Programs', 'CauseTrail', 'versions', versionId)
  const dataRoot = path.join(localAppData, 'CauseTrail'), output = path.join(root, 'input')
  mkdirSync(installationRoot, { recursive: true }); mkdirSync(path.join(output, 'run-input'), { recursive: true })
  const put = (p: string, content: string | Buffer) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, content) }
  const save = (p: string, obj: unknown) => put(p, JSON.stringify(obj, null, 2))
  const compiler = generic?.compiler ?? '// TEST_ONLY_NOT_A_REAL_COMPILER\n'
  const projectManifest = generic && Object.keys(generic.initialFiles).sort()
  const assets = generic && projectManifest ? prepareDockerGenericTSValidatorAssets(compiler, projectManifest, generic.project)
    : prepareDockerTTLValidatorAssets(compiler)
  const worker = { distribution: 'TEST_ONLY', dockerAccess: 'USER_SOCKET', nodePath: '/home/test/node', workerPath: '/home/test/worker.mjs',
    nodeSha256: sha('test-node'), workerSha256: sha('test-worker'), accessContract: { protocol: 'causetrail-linux-docker-access-v1',
      linuxUser: 'test', uid: 1000, gid: 1000, requiredGroups: [986], endpoint: 'unix:///var/run/docker.sock', daemonId: 'test-only',
      daemonVersion: '1.2.3', architecture: 'amd64', imageId: 'sha256:' + sha('test-image'), dockerCliSha256: sha('test-docker'), runtimeDependencies: [] },
    validatorAssets: { root: '/home/test/assets', manifestDigest: sha('test-inventory'), files: assets.contract.files } }
  for (const [p, b] of [['controller.mjs', '// test-only-controller'], ['node.exe', 'test-only-node'], ['worker.json', JSON.stringify(worker)],
    ['coding-v2-network-guard.mjs', '// test-only-preload'], ['validator-assets/trusted/ttl-compiler.mjs', compiler],
    ['validator-assets/' + path.basename(assets.contract.compilerInvocation), assets.compileRunner],
    ['validator-assets/' + assets.contract.candidateInvocation, assets.candidateWorker],
    [`validator-assets/${generic ? 'generic' : 'ttl'}-candidate-adapter.mjs`, assets.candidateAdapter]]) put(path.join(installationRoot, p), b)
  const files = ['controller.mjs', 'node.exe', 'worker.json', 'coding-v2-network-guard.mjs', ...assets.contract.files.map(x => 'validator-assets/' + x.path)]
    .map(p => { const b = readFileSync(path.join(installationRoot, p)); return { path: p, bytes: b.length, sha256: sha(b) } })
  const spec: VersionPackage = { schema: 'causetrail.current-user.package.v1', versionId, files, installationDigest: '0'.repeat(64) }
  spec.installationDigest = canonical(versionInventory({ installationRoot, versionId }, spec))
  const controllerPackagePath = path.join(root, 'CONTROLLER_PACKAGE.json'); save(controllerPackagePath, spec)
  const controllerPackageSha256 = sha(readFileSync(controllerPackagePath))
  const acceptedPath = path.join(dataRoot, 'config', 'versions', versionId, 'accepted.json')
  save(acceptedPath, { schema: 'causetrail.current-user.version-acceptance.v1', status: 'USER_VERSION_READBACK_ACCEPTED', ownerSid: testSid,
    versionId, installationRoot, controllerPackageSha256, installationDigest: spec.installationDigest, inspectorPid: 123,
    inspectorIdentity: { sid: testSid, integrityRid: 8192, pid: 123 }, acceptedAt: new Date().toISOString() })
  const runId = randomUUID().replaceAll('-', ''), taskId = 'TEST_ONLY_' + runId
  const runRoot = path.join(dataRoot, 'runs', runId), now = Date.now() - 1000
  const issuedAt = new Date(now).toISOString(), expiresAt = new Date(now + 3600000).toISOString()
  const entry = generic?.project.entry ?? 'src/ttl-cache.ts'
  const task = { taskId, runId, objective: generic?.objective ?? 'TEST_ONLY resource-free input qualification',
    requirements: generic ? ['Implement the named TypeScript export using local calls and primitive values.'] : [...TTL_REQUIREMENTS],
    initialSource: generic?.initialFiles[entry] ?? TTL_DEFECTIVE_STARTER,
    ...(generic ? { manifest: projectManifest, initialFiles: generic.initialFiles, project: generic.project } : {}),
    sourcePath: path.join(runRoot, 'workspace', entry), runnerPath: path.join(runRoot, 'workspace/check.mjs'),
    runnerSha256: sha(projectManifest ? createGenericTSDevelopmentRunner(projectManifest) : createDockerTTLDevelopmentRunner()),
    network: { mode: 'HTTP_CONNECT', proxyUrl: 'http://127.0.0.1:7897' },
    modelTimeoutMs: 300000, responsesStreaming: false, runBudgetMode: 'TOKEN_V2' }
  const roles = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => {
    const fixed = CONFIRMED_TRIAL_PROVIDERS[role]
    return [role, { providerId: fixed.providerId, model: fixed.model, endpoint: fixed.allowedEndpoint, contextWindowTokens: 32768,
      maxInputTokens: 24576, maxOutputTokens: 4096, maxWireBytes: 262144, usageFormat: 'RESPONSES', outputLimitParameter: 'max_output_tokens',
      capabilityEvidence: fixed.capabilityEvidence, capabilityStatus: 'REVIEWED_CONFIGURATION_REMOTE_UNVERIFIED' }]
  }))
  const grant = { protocol: 'formal-joint-token-grant-v2', grantId: randomUUID(), authorityId: 'CURRENT_USER_OWNER', taskId, runId, taskDigest: canonical(task),
    attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' }, issuedAt, expiresAt,
    limits: { ...FORMAL_TOKEN_LIMITS, maxRunTokens: 221056, maxOutputTokensPerRequest: 4096 }, roles,
    extensionAuthority: { authorityId: 'CURRENT_USER_OWNER', extensible: false }, riskAcceptance: 'TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP' }
  const automation = { schema: generic ? 'causetrail.current-user.project-automation.v1' : 'causetrail.current-user.automation.v1',
    taskId, runId, baseHead: 'a'.repeat(40), initialSha256: candidateContentSha(task.initialSource, generic?.initialFiles),
    runnerSha256: task.runnerSha256, testManifestDigest: assets.testManifestDigest, imageId: worker.accessContract.imageId,
    candidatePath: entry, candidateReview: generic ? 'FIXED_TYPESCRIPT_PROJECT_SCOPE_ONLY' : 'FIXED_TTL_SCOPE_ONLY',
    ...(generic ? { projectManifest, behaviorChecks: generic.project.cases.length } : {}), checkpoint: 'TRUSTED_DOCKER_VALIDATOR_REQUIRED',
    maximumCandidates: 1, maximumUses: 1, automaticRetries: 0 }
  const packageObject = { schema: 'causetrail.current-user.run-input-package.v1', taskId, runId, files: [] as { path: string; bytes: number; sha256: string }[] }
  const plan = { schema: 'causetrail.current-user.run-plan.v2', trustModel: CURRENT_USER_TRUST, taskId, runId, ownerSid: testSid,
    installationRoot, dataRoot, versionId, issuedAt, expiresAt, maximumUses: 1, automaticRetries: 0,
    purposes: ['USER_RUN_ACCEPTED_VERSION', 'USER_ADMISSION_FINALIZE', 'USER_TASK_GRANT_START', 'PAID_SUPERVISOR', 'PAID_EXECUTOR', 'INDEPENDENT_VALIDATION_CHECKPOINT_COORDINATOR'],
    limits: { tokens: 221056, supervisorRequests: 3, executorRequests: 8, durationMs: 2700000 }, packageSha256: '' }
  const manifest = { schema: 'causetrail.current-user.run-input.v1', trustModel: CURRENT_USER_TRUST, controllerVersionId: versionId, controllerPackageSha256,
    taskId, runId, ownerSid: testSid, runPlanFile: 'RUN_PLAN.json', runPlanSha256: '', runPackageFile: 'RUN_PACKAGE.json', runPackageSha256: '',
    modelProviders: roles, executorProxyContract: { mode: 'HTTP_CONNECT', proxyUrl: 'http://127.0.0.1:7897', targetAuthority: 'www.codex2api.com:443', directFallback: false },
    tokenBudget: 221056, requestBudget: { supervisor: 3, executor: 8 }, timeoutBudget: { runMs: 2700000, modelRequestMs: 300000, toolMs: 120000, validatorMs: 300000 },
    automationPolicy: automation, credentialReferences: { SUPERVISOR: 'env:MINICODE_SUPERVISOR_API_KEY', EXECUTOR: 'env:MINICODE_EXECUTOR_API_KEY' },
    admissionTaskGrant: { taskDigest: '', tokenGrantDigest: '', automationDigest: '', installationDigest: spec.installationDigest, imageId: automation.imageId,
      testManifestDigest: automation.testManifestDigest, admissionPurpose: 'USER_ADMISSION_FINALIZE', taskPurpose: 'USER_TASK_GRANT_START', maximumCandidates: 1, automaticRetries: 0 },
    maximumUses: 1, automaticRetries: 0 } as unknown as RunInputManifest
  const manifestPath = path.join(output, 'RUN_INPUT_MANIFEST.json')
  let identity = { sid: testSid, integrityRid: 8192 }
  const options = () => ({ localAppData, identity: () => identity, manifestPath, manifestSha256: sha(readFileSync(manifestPath)), controllerPackagePath, controllerPackageSha256 })
  const freeze = () => {
    for (const [n, obj] of [['task.json', task], ['token-grant.json', grant], ['automation.json', automation]] as const) save(path.join(output, 'run-input', n), obj)
    packageObject.files = ['task.json', 'token-grant.json', 'automation.json'].map(p => {
      const b = readFileSync(path.join(output, 'run-input', p)); return { path: p, bytes: b.length, sha256: sha(b) }
    })
    save(path.join(output, 'RUN_PACKAGE.json'), packageObject); plan.packageSha256 = sha(readFileSync(path.join(output, 'RUN_PACKAGE.json')))
    save(path.join(output, 'RUN_PLAN.json'), plan)
    manifest.runPlanSha256 = sha(readFileSync(path.join(output, 'RUN_PLAN.json'))); manifest.runPackageSha256 = plan.packageSha256
    manifest.admissionTaskGrant.taskDigest = canonical(task); manifest.admissionTaskGrant.tokenGrantDigest = canonical(grant); manifest.admissionTaskGrant.automationDigest = canonical(automation)
    save(manifestPath, manifest)
  }
  freeze()
  return { root, output, localAppData, installationRoot, dataRoot, manifest, plan, packageObject, spec, worker, task, grant, automation,
    acceptedPath, controllerPackagePath, manifestPath, options, freeze, save, put, load: () => loadRunInput(options()),
    changeIdentity: () => { identity = { sid: testSid.replace('1002', '1003'), integrityRid: 8192 } } }
}
