import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const worker = path.join(root, 'test/maintenance-authority-process.ps1')
const windowsOnly = { skip: process.platform !== 'win32' }
const runId = '7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6'
const taskId = 'CAUSETRAIL_JOINT_TEST_ONLY_' + runId
const keys = generateKeyPairSync('rsa', { modulusLength: 3072 })
const publicJwk = keys.publicKey.export({ format: 'jwk' })
const publicKey = { modulus: Buffer.from(publicJwk.n!, 'base64url').toString('base64'), exponent: Buffer.from(publicJwk.e!, 'base64url').toString('base64') }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const publicKeySha256 = hash('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + publicKey.modulus + '\n' + publicKey.exponent)
const evidence: Array<Record<string, unknown>> = []
const writeJson = (filename: string, value: unknown) => writeFile(filename, JSON.stringify(value, null, 2), { flag: 'w' })

function invoke(args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules' } })
    let stdout = '', stderr = ''
    const timeout = setTimeout(() => child.kill(), 60000)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => { clearTimeout(timeout); evidence.push({ args, code, stdout, stderr }); resolve({ code, stdout, stderr }) })
  })
}

async function fixture(options: { expired?: boolean } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'causetrail-maintenance-test-'))
  const runRoot = path.join(directory, 'run'), freezeRoot = path.join(runRoot, 'freeze')
  const packageRoot = path.join(freezeRoot, 'maintenance-package'), stage = path.join(freezeRoot, 'authorization-request-final')
  const evidenceOutput = path.join(freezeRoot, 'deployment-evidence'), state = path.join(directory, 'state'), target = path.join(directory, 'never-created-target')
  for (const folder of [packageRoot, path.join(stage, 'code'), path.join(stage, 'initial'), evidenceOutput, state]) await mkdir(folder, { recursive: true })
  await writeFile(path.join(packageRoot, 'deploy-approved-joint-test-only.ps1'), "$ErrorActionPreference = 'Stop'\nthrow 'OFFLINE_PACKAGE_BODY_MUST_NOT_RUN'\n")
  await writeFile(path.join(packageRoot, 'DeploymentAccess.cs'), 'TEST_ONLY_UNUSED_HELPER')
  const built = await invoke(['-File', worker, '-FixtureRoot', directory, '-BuildLauncher'])
  assert.equal(built.code, 0, built.stderr)
  const fileEntry = async (filename: string, relative: string) => {
    const bytes = await readFile(filename)
    return { relative, length: bytes.length, sha256: hash(bytes) }
  }
  const assets = []
  for (let index = 0; index < 13; index++) {
    const relative = 'asset-' + index + '.txt', content = 'TEST_ONLY_ASSET_' + index
    await writeFile(path.join(stage, 'code', relative), content)
    assets.push({ path: relative, length: Buffer.byteLength(content), sha256: hash(content) })
  }
  const initialFiles = []
  for (let index = 0; index < 6; index++) {
    const relative = 'initial-' + index + '.json', content = JSON.stringify({ testOnly: true, index })
    await writeFile(path.join(stage, 'initial', relative), content)
    initialFiles.push({ path: relative, length: Buffer.byteLength(content), sha256: hash(content) })
  }
  const issuedAt = new Date(Date.now() - (options.expired ? 10800000 : 60000)).toISOString()
  const expiresAt = new Date(Date.parse(issuedAt) + 7200000).toISOString()
  const joint = { protocol: 'formal-joint-controller-v1', sessionRoot: path.join(target, 'control', runId, 'session'), maximumRuns: 1, humanPolicy: 'EXPLICIT_TERMINAL_EACH_CHECKPOINT', testOnly: { issuedAt, expiresAt } }
  await writeJson(path.join(stage, 'code/joint-authorization.json'), joint)
  await writeJson(path.join(stage, 'code/assets.json'), { taskId, runId, versionRoot: target, files: assets })
  await writeJson(path.join(stage, 'code/build-contract.json'), { inputs: Array.from({ length: 465 }, (_, index) => ({ path: 'TEST_ONLY_' + index })) })
  const fileHash = async (filename: string) => hash(await readFile(filename))
  const jointAuthorizationSha256 = await fileHash(path.join(stage, 'code/joint-authorization.json'))
  const assetsSha256 = await fileHash(path.join(stage, 'code/assets.json'))
  const buildContractSha256 = await fileHash(path.join(stage, 'code/build-contract.json'))
  const scope = { taskId, runId, versionRoot: target, issuedAt, expiresAt, retries: 0, maximumPaidModelRequests: 0, maximumFee: 0, mode: 'WINDOWS_JOINT_TEST_ONLY_V1', assets, initialFiles, configurationSha256: jointAuthorizationSha256, manifestSha256: assetsSha256, buildContractSha256 }
  await writeJson(path.join(stage, 'SCOPE.json'), scope)
  const scopeSha256 = await fileHash(path.join(stage, 'SCOPE.json'))
  const acl = { runId, versionRoot: target, scopeSha256, rules: Array.from({ length: 13 }, (_, index) => ({ relative: 'TEST_ONLY_' + index, owner: 'TEST_ONLY_NEVER_APPLIED' })) }
  await writeJson(path.join(stage, 'ACL_PLAN.json'), acl)
  const aclPlanSha256 = await fileHash(path.join(stage, 'ACL_PLAN.json'))
  await writeJson(path.join(stage, 'FREEZE_INDEX.json'), { taskId, runId, scopeSha256, aclPlanSha256, configurationSha256: jointAuthorizationSha256, manifestSha256: assetsSha256, buildContractSha256 })
  const freezeIndexSha256 = await fileHash(path.join(stage, 'FREEZE_INDEX.json'))
  await writeJson(path.join(runRoot, 'LAUNCH_REVIEW_INDEX.json'), { taskId, runId, versionRoot: target, currentRequestSha256: 'REQUEST_ONLY_NOT_SIGNED' })
  const reviewIndexSha256 = await fileHash(path.join(runRoot, 'LAUNCH_REVIEW_INDEX.json'))
  const files = {
    launcher: await fileEntry(path.join(packageRoot, 'launch-approved-deployment.ps1'), 'launch-approved-deployment.ps1'),
    deployment: await fileEntry(path.join(packageRoot, 'deploy-approved-joint-test-only.ps1'), 'deploy-approved-joint-test-only.ps1'),
    deploymentAccess: await fileEntry(path.join(packageRoot, 'DeploymentAccess.cs'), 'DeploymentAccess.cs'),
  }
  const binding = { schema: 'causetrail.jit.refreeze.binding.v3', taskId, runId, versionRoot: target, freezeRoot, packageRoot, evidenceOutput, maintenanceAuthority: 'CAUSETRAIL_HOST_MAINTENANCE_V1', files, reviewIndex: { relativeToRunOutputRoot: 'LAUNCH_REVIEW_INDEX.json', absolutePath: path.join(runRoot, 'LAUNCH_REVIEW_INDEX.json'), sha256: reviewIndexSha256 }, productionFreeze: { scopeSha256, aclPlanSha256, freezeIndexSha256, jointAuthorizationSha256, assetsSha256, buildContractSha256, assets: 13, inputs: 465 }, boundaries: { deploymentCount: 1, automaticRetries: 0, paidProviderRequests: 0, controllerStart: false, candidateStart: false, validatorStart: false } }
  await writeJson(path.join(packageRoot, 'package-binding.json'), binding)
  const packageBindingSha256 = await fileHash(path.join(packageRoot, 'package-binding.json'))
  const fields = { TaskId: taskId, RunId: runId, IssuedAt: issuedAt, ExpiresAt: expiresAt, 'Version root': target, 'Freeze root': freezeRoot, 'Package root': packageRoot, 'Deployment evidence output': evidenceOutput, 'SCOPE SHA256': scopeSha256, 'ACL_PLAN SHA256': aclPlanSha256, 'FREEZE_INDEX SHA256': freezeIndexSha256, 'Joint authorization SHA256': jointAuthorizationSha256, 'Package binding SHA256': packageBindingSha256, 'Launcher SHA256': files.launcher.sha256, 'Deployment script SHA256': files.deployment.sha256, 'DeploymentAccess.cs SHA256': files.deploymentAccess.sha256, 'Automatic retries': '0', 'Paid model requests': '0' }
  await writeFile(path.join(stage, 'TEST_ONLY_REQUEST.md'), '# TEST_ONLY_NOT_A_FORMAL_APPLICATION\n' + Object.entries(fields).map(([name, value]) => '- ' + name + ': ' + value).join('\n') + '\n')
  const requestSha256 = await fileHash(path.join(stage, 'TEST_ONLY_REQUEST.md'))
  const freezeManifest = { status: 'REQUEST_ONLY_NOT_AUTHORIZED_OR_DEPLOYED', testOnly: true, taskId, runId, issuedAt, expiresAt, request: { path: path.join(stage, 'TEST_ONLY_REQUEST.md'), sha256: requestSha256, length: (await readFile(path.join(stage, 'TEST_ONLY_REQUEST.md'))).length }, scopeSha256, aclPlanSha256, freezeIndexSha256, packageBindingSha256, reviewIndexSha256, launcherSha256: files.launcher.sha256, deploymentSha256: files.deployment.sha256, helperSha256: files.deploymentAccess.sha256 }
  await writeJson(path.join(freezeRoot, 'CANDIDATE_MANIFEST.json'), freezeManifest)
  const freezeManifestSha256 = await fileHash(path.join(freezeRoot, 'CANDIDATE_MANIFEST.json'))
  const policy = { runRoot, taskId, runId, target, maintenanceSid: 'test-maintainer', keyId: 'test-maintenance-key', hostId: 'test-host', publicKey, publicKeySha256 }
  const context = { taskId, runId, runRoot, freezeRoot, packageRoot, evidenceOutput, target, requestSha256, packageBindingSha256, scopeSha256, aclPlanSha256, freezeIndexSha256, freezeManifestSha256, reviewIndexSha256, launcherSha256: files.launcher.sha256, deploymentSha256: files.deployment.sha256, issuedAt, expiresAt }
  const payload = { purpose: 'CAUSETRAIL_HOST_MAINTENANCE_V1', environment: 'TEST_ONLY', approvalId: randomUUID().replaceAll('-', ''), keyId: policy.keyId, hostId: policy.hostId, maintenanceSid: policy.maintenanceSid, operation: 'DEPLOY_FROZEN_JOINT_TEST_ONLY', maxUses: 1, retries: 0, roleStarts: 0, paidRequests: 0, ...context }
  const data = { environment: 'TEST_ONLY', freezeRoot, requestSha256, policy, identity: { sid: 'test-maintainer', elevated: true, integritySid: 'S-1-16-12288', restorePrivilegePresent: true } }
  await writeJson(path.join(directory, 'fixture.json'), data)
  async function approve(changes: Record<string, unknown> = {}) {
    const bytes = Buffer.from(JSON.stringify({ ...payload, ...changes }))
    await writeJson(path.join(directory, 'approval.json'), { schema: 'causetrail.maintenance.grant.v1', payloadBase64: bytes.toString('base64'), signatureBase64: sign('sha256', bytes, keys.privateKey).toString('base64') })
  }
  async function run(simulation = 'Return') {
    const result = await invoke(['-File', worker, '-FixtureRoot', directory, '-Simulation', simulation])
    return result
  }
  return { directory, data, stage, state, packageRoot, binding, scope, acl, fields, payload, freezeManifest, approve, run }
}

it('maintenance: missing approval fails before consumption', windowsOnly, async () => {
  const sample = await fixture(), result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_APPROVAL_MISSING/)
  assert.deepEqual(await readdir(sample.state), [])
})

it('maintenance: valid test approval dispatches only the fixed simulator', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  const result = await sample.run()
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /PASS_OFFLINE_SIMULATED_DISPATCH/)
  assert.match(result.stdout, /"realLauncherExecuted":false/)
  assert.equal((await readdir(sample.state)).filter(name => name.endsWith('.claim.json')).length, 1)
  const claim = JSON.parse(await readFile(path.join(sample.state, sample.data.requestSha256 + '.claim.json'), 'utf8'))
  assert.deepEqual(Buffer.from(claim.grantBytesBase64, 'base64'), await readFile(path.join(sample.directory, 'approval.json')))
})

it('maintenance: invalid signature fails closed', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  const filename = path.join(sample.directory, 'approval.json'), grant = JSON.parse(await readFile(filename, 'utf8'))
  grant.signatureBase64 = Buffer.alloc(384).toString('base64'); await writeJson(filename, grant)
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_SIGNATURE_REJECTED/)
})

for (const [field, value] of Object.entries({ purpose: 'CODING_AUTHORIZATION_V2', environment: 'PRODUCTION', runId: 'wrong-run', requestSha256: '0'.repeat(64), packageBindingSha256: '0'.repeat(64), target: 'C:\\wrong-target', aclPlanSha256: '0'.repeat(64), operation: 'START_CONTROLLER', maintenanceSid: 'other-maintainer' })) {
  it('maintenance: signed wrong ' + field + ' is rejected', windowsOnly, async () => {
    const sample = await fixture(); await sample.approve({ [field]: value })
    const result = await sample.run()
    assert.equal(result.code, 1); assert.match(result.stderr, new RegExp('MAINTENANCE_GRANT_BINDING_MISMATCH:' + field))
    assert.deepEqual(await readdir(sample.state), [])
  })
}

it('maintenance: expired request fails before approval consumption', windowsOnly, async () => {
  const sample = await fixture({ expired: true }); await sample.approve()
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_REQUEST_EXPIRED_OR_INVALID/)
})

for (const change of [{ sid: 'wrong-identity' }, { elevated: false }, { integritySid: 'S-1-16-8192' }, { restorePrivilegePresent: false }]) {
  it('maintenance: wrong simulated token ' + Object.keys(change)[0] + ' is rejected', windowsOnly, async () => {
    const sample = await fixture(); await sample.approve()
    Object.assign(sample.data.identity, change); await writeJson(path.join(sample.directory, 'fixture.json'), sample.data)
    const result = await sample.run()
    assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_IDENTITY_REJECTED/)
  })
}

it('maintenance: replay and concurrent processes have one winner', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  const results = await Promise.all([sample.run(), sample.run()])
  assert.deepEqual(results.map(result => result.code).sort(), [0, 1], JSON.stringify(results))
  assert.match(results.find(result => result.code === 1)!.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
  assert.equal((await sample.run()).code, 1)
  assert.equal((await readdir(sample.state)).filter(name => name.endsWith('.claim.json')).length, 1)
})

for (const [simulation, exitCode] of [['Fail', 1], ['Crash', 86]] as const) {
  it('maintenance: consumption survives ' + simulation, windowsOnly, async () => {
    const sample = await fixture(); await sample.approve()
    const first = await sample.run(simulation)
    assert.equal(first.code, exitCode, first.stderr)
    const claim = JSON.parse(await readFile(path.join(sample.state, sample.data.requestSha256 + '.claim.json'), 'utf8'))
    assert.equal(claim.state, 'CONSUMED_NO_RETRY')
    const retry = await sample.run()
    assert.equal(retry.code, 1); assert.match(retry.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
  })
}

it('maintenance: corrupt partial claim is never reopened', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  await writeFile(path.join(sample.state, sample.data.requestSha256 + '.claim.json'), '{')
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
})

it('maintenance: altered package content is rejected', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  await writeFile(path.join(sample.packageRoot, 'DeploymentAccess.cs'), 'CHANGED')
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_FILE_HASH_MISMATCH/)
})

it('maintenance: hard-linked dependency is rejected by the opened handle', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  await link(path.join(sample.packageRoot, 'DeploymentAccess.cs'), path.join(sample.directory, 'hardlink-helper.cs'))
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_FILE_IDENTITY_REJECTED/)
  assert.deepEqual(await readdir(sample.state), [])
})

it('maintenance: stale package root is rejected by the consumer', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  sample.binding.packageRoot = path.join(sample.directory, 'old-freeze/maintenance-package')
  await writeJson(path.join(sample.packageRoot, 'package-binding.json'), sample.binding)
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /PACKAGE_PATH_BINDING_MISMATCH/)
})

it('maintenance: old Run authorization is not read', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  const old = path.join(sample.data.policy.runRoot, 'authorization-request-final')
  await mkdir(old); await writeFile(path.join(old, 'SCOPE.json'), 'INVALID_HISTORICAL_SCOPE')
  const result = await sample.run()
  assert.equal(result.code, 0, result.stderr)
})

it('maintenance: revoked approval and altered review index fail before a claim', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  await writeFile(path.join(sample.state, sample.data.requestSha256 + '.revoked'), 'TEST_ONLY_REVOCATION')
  const revoked = await sample.run()
  assert.equal(revoked.code, 1); assert.match(revoked.stderr, /MAINTENANCE_APPROVAL_REVOKED/)
  await writeJson(path.join(sample.data.policy.runRoot, 'LAUNCH_REVIEW_INDEX.json'), { runId: 'wrong-run' })
  const altered = await sample.run()
  assert.equal(altered.code, 1); assert.match(altered.stderr, /MAINTENANCE_FILE_HASH_MISMATCH/)
  assert.equal((await readdir(sample.state)).filter(name => name.endsWith('.claim.json')).length, 0)
})

it('maintenance: an altered request field cannot pass even with an updated request hash', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  const filename = path.join(sample.stage, 'TEST_ONLY_REQUEST.md')
  const changed = (await readFile(filename, 'utf8')).replace('- RunId: ' + runId, '- RunId: $runId')
  await writeFile(filename, changed)
  sample.data.requestSha256 = hash(changed)
  await writeJson(path.join(sample.directory, 'fixture.json'), sample.data)
  sample.freezeManifest.request.sha256 = hash(changed)
  sample.freezeManifest.request.length = Buffer.byteLength(changed)
  await writeJson(path.join(sample.data.freezeRoot, 'CANDIDATE_MANIFEST.json'), sample.freezeManifest)
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_REQUEST_FIELD_MISMATCH:RunId/)
})

it('maintenance: production candidate generator emits both mandatory guards', windowsOnly, async () => {
  const sample = await fixture()
  const sourceText = [
    "$ErrorActionPreference = 'Stop'",
    'function Require([bool]$ok, [string]$reason) { if (-not $ok) { throw $reason } }',
    "$runRoot = 'D:\\MiniCode\\minicode-reproduction\\outputs\\next-safe-recovery-" + runId + "'",
    '$base = $runRoot', '$historyBase = $base',
    "$freezeRoot = [IO.Path]::GetFullPath((Split-Path -Parent $packageRoot)).TrimEnd('\\')",
    "$stage = Join-Path $freezeRoot 'authorization-request-final'",
    "throw 'OFFLINE_GENERATOR_SAMPLE_MUST_NOT_RUN'", '',
  ].join('\n')
  await writeFile(path.join(sample.packageRoot, 'deploy-approved-joint-test-only.ps1'), sourceText)
  await writeJson(path.join(sample.packageRoot, 'package-binding.json'), { ...sample.binding, status: 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED', offlineTestOutput: path.join(sample.directory, 'offline') })
  for (const filename of ['candidate.ts', 'expected-input-snapshot.json', 'initialization.json', 'controller-initialization-only.mjs', 'validator-initialization-only.mjs']) await writeFile(path.join(sample.stage, filename), 'TEST_ONLY_UNUSED')
  const outputBase = path.join(sample.directory, 'generated')
  await mkdir(outputBase)
  const result = await invoke(['-File', path.join(root, 'scripts/prepare-causetrail-launcher-runtime-candidate.ps1'), '-RunId', runId, '-SourcePackage', sample.packageRoot, '-OutputBase', outputBase])
  assert.equal(result.code, 0, result.stderr)
  const candidates = await readdir(outputBase)
  assert.equal(candidates.length, 1)
  const packageRoot = path.join(outputBase, candidates[0]!, 'maintenance-package')
  const binding = JSON.parse(await readFile(path.join(packageRoot, 'package-binding.json'), 'utf8'))
  assert.equal(binding.maintenanceAuthority, 'CAUSETRAIL_HOST_MAINTENANCE_V1')
  assert.equal(binding.status, 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED')
  const deployment = await readFile(path.join(packageRoot, 'deploy-approved-joint-test-only.ps1'))
  const launcher = await readFile(path.join(packageRoot, 'launch-approved-deployment.ps1'), 'utf8')
  assert.match(deployment.toString(), /Assert-CauseTrailMaintenanceDispatch -Stage Deployment/)
  assert.match(launcher, /Assert-CauseTrailMaintenanceDispatch -Stage Launcher/)
  assert.deepEqual(Buffer.from(launcher.match(/^try\{\$e='([^']+)'/)![1]!, 'base64'), deployment)
  assert.equal(binding.files.deployment.sha256, hash(deployment))
  assert.equal(binding.files.launcher.sha256, hash(launcher))
  const frozenOutput = path.join(sample.directory, 'must-not-freeze')
  const rejected = await invoke(['-File', path.join(root, 'scripts/prepare-causetrail-jit-authorization-artifact.ps1'), '-FreezeRoot', sample.data.freezeRoot, '-CandidateRoot', frozenOutput])
  assert.equal(rejected.code, 1)
  assert.match(rejected.stderr, /MAINTENANCE_DEPLOYMENT_GUARD_MISSING/)
  assert.equal((await readdir(sample.directory)).includes('must-not-freeze'), false)
})

it('maintenance: supported direct entries reject without a claimed host context', windowsOnly, async () => {
  const sample = await fixture()
  for (const name of ['launch-approved-deployment.ps1', 'deploy-approved-joint-test-only.ps1']) {
    const filename = path.join(sample.packageRoot, name)
    const command = "Import-Module '" + path.join(root, 'scripts/CauseTrail.Maintenance.psm1').replaceAll("'", "''") + "'; & '" + filename.replaceAll("'", "''") + "'"
    const result = await invoke(['-Command', command])
    assert.notEqual(result.code, 0); assert.match(result.stderr, /MAINTENANCE_TRUSTED_DISPATCH_REQUIRED/)
    assert.doesNotMatch(result.stderr, /OFFLINE_PACKAGE_BODY_MUST_NOT_RUN/)
  }
  const production = await invoke(['-File', path.join(root, 'scripts/invoke-causetrail-maintenance.ps1'), '-FreezeRoot', sample.data.freezeRoot, '-RequestSha256', sample.data.requestSha256])
  assert.equal(production.code, 1); assert.match(production.stderr, /MAINTENANCE_TRUST_ANCHOR_NOT_INSTALLED/)
  assert.deepEqual(await readdir(sample.state), [])
})

it('maintenance: offline adapter rejects normalized paths outside its fixture', windowsOnly, async () => {
  const sample = await fixture(); await sample.approve()
  sample.data.policy.target = sample.directory + '\\..\\outside-target'
  await writeJson(path.join(sample.directory, 'fixture.json'), sample.data)
  const result = await sample.run()
  assert.equal(result.code, 1); assert.match(result.stderr, /MAINTENANCE_TEST_PATH_ESCAPE/)
  assert.deepEqual(await readdir(sample.state), [])
})

after(async () => {
  if (process.platform !== 'win32') return
  const directory = await mkdtemp(path.join(os.tmpdir(), 'causetrail-maintenance-results-'))
  const filename = path.join(directory, 'offline-process-results.json')
  await writeJson(filename, { kind: 'TEST_ONLY_RAW_PROCESS_RESULTS_NOT_PRODUCTION_ACCEPTANCE', runId, environment: 'WinPS5.1', protectedWrites: 0, formalLauncherExecuted: false, results: evidence })
  console.log('MAINTENANCE_OFFLINE_EVIDENCE=' + filename)
})
