import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { formalLiveIdentity, formalLiveTask, FORMAL_FEE_AUTHORITY, HISTORICAL_TEST_RUN, assertFormalLiveBindings } from '../src/multi-agent/trial-formal-live.js'
import { parseBoundedTrialGrant } from '../src/multi-agent/trial-live-consent.js'
import { JOINT_CODE_FILES } from '../src/multi-agent/trial-joint-assets.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { renderFormalPackage, readFormalReference } from '../scripts/prepare-causetrail-formal-live.js'
import { offlineFeeGrant } from './trial-bounded-fee-fixture.js'
import { boundedNativeWait, assertNativeValidatorScope } from '../src/multi-agent/trial-native-validator.js'
import { jointValidatorDeployment } from '../src/multi-agent/trial-joint-controller.js'

const runId = 'b34557e9dfbc4b7ca8488a43a6bc6b50', identity = formalLiveIdentity(runId), task = formalLiveTask(runId, null)
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const reference = readFormalReference(), stage = 'authorization-request-final/', pkg = 'maintenance-package/'
function inputs(output: string) {
  const grant = offlineFeeGrant(task); grant.authorityId = FORMAL_FEE_AUTHORITY
  const billing = {} as Record<'SUPERVISOR' | 'EXECUTOR', Buffer>
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    grant.roles[role].billing.reviewedBy = FORMAL_FEE_AUTHORITY
    billing[role] = Buffer.from(JSON.stringify(grant.roles[role].billing))
    grant.roles[role].evidenceSha256 = hash(billing[role])
  }
  const assets = new Map(JOINT_CODE_FILES.map(file => [file, Buffer.from('OFFLINE_VIRTUAL_ASSET_MUST_NOT_EXECUTE:' + file)]))
  assets.set('runtime/ttl-runner.mjs', Buffer.from(createTTLRunner(pathToFileURL(path.join(identity.versionRoot, 'code/runtime/ttl-compiler.mjs')).href, true)))
  const contract = { layout: 'JOINT_CODE_V1', versionRoot: identity.versionRoot,
    files: [...assets].map(([file, bytes]) => ({ path: file, length: bytes.length, sha256: hash(bytes) })),
    inputs: [{ file: 'OFFLINE_VIRTUAL_BUILD_NOT_PRODUCTION', sha256: 'a'.repeat(64) }] }
  return { reference, output, runId, grant, billing, assets, contract }
}

it('formal generated contract: fresh Task/Run, exact asset/metadata/ACL paths, no test candidate or old authorization', () => {
  const options = inputs(path.join(tmpdir(), 'offline-formal-not-deployed/candidate'))
  const files = renderFormalPackage(options), read = (relative: string) => JSON.parse(files.get(relative)!.toString())
  const scope = read(stage + 'SCOPE.json'), joint = read(stage + 'code/joint-authorization.json'), acl = read(stage + 'ACL_PLAN.json')
  assert.equal(scope.taskId, task.taskId); assert.equal(scope.versionRoot, identity.versionRoot)
  assert.equal(scope.issuedAt, null); assert.equal(scope.expiresAt, null); assert.equal(joint.testOnly, undefined)
  assert.equal(scope.assets.length, 13); assert.equal(scope.initialFiles.length, 6); assert.equal(scope.billingEvidence.length, 2)
  assert.equal(scope.maximumPaidModelRequests, 0); assert.equal(scope.maximumFee, 0); assert.equal(scope.runtimeAuthorization.maxRequests, 2)
  assert.equal(acl.rules.length, 13); assert.equal(acl.scopeSha256, hash(files.get(stage + 'SCOPE.json')!))
  const validator = jointValidatorDeployment(read(stage + 'code/assets.json'))
  assertNativeValidatorScope(validator, sha256Canonical(validator))
  assert.equal(validator.taskId, task.taskId); assert.equal(validator.runId, runId); assert.equal(validator.attemptId, runId + '-attempt-B')
  const originalAcl = JSON.parse(reference.get(stage + 'ACL_PLAN.json')!.toString())
  assert.deepEqual(acl.rules.map((item: any) => item.prospectiveSddl), originalAcl.rules.map((item: any) => item.prospectiveSddl))
  const body = files.get(pkg + 'deploy-approved-joint-test-only.ps1')!.toString()
  assert.ok(body.includes('$expectedProtected = ') && body.includes('VERSION_ALREADY_EXISTS_STOP_NO_RETRY'))
  assert.ok(!body.includes('$config.testOnly.') && !body.includes('$maintenanceAdmission.reviewIndexSha256'))
  assert.ok(body.includes("'DEPLOYMENT_FILE_SET_MISMATCH'")); assert.ok(body.includes('$files.Count -eq 23'))
  assert.ok(body.includes('REVIEW_PIN_CHANGED') && body.includes('ORIGINAL_REVIEW_EVIDENCE_CHANGED'))
  const protectedObjects = ['.', ...scope.directoriesToCreate, ...scope.assets.map((entry: any) => 'code/' + entry.path),
    'code/assets.json', 'code/joint-authorization.json', ...scope.billingEvidence.map((entry: any) => 'code/' + entry.path), ...scope.initialFiles.map((entry: any) => entry.path)]
  const rulePaths = new Set(acl.rules.map((entry: any) => entry.relative)), workspace = 'control/' + runId + '/session/workspace/'
  const protectedCount = protectedObjects.filter(relative => (['.', ...scope.directoriesToCreate].includes(relative) && !relative.startsWith(workspace)) || rulePaths.has(relative) || relative.startsWith('code/')).length
  assert.equal(protectedCount, 31); assert.equal(protectedObjects.length - protectedCount, 7)
  for (const bytes of files.values()) for (const old of ['9af36f3b9d6d3362a51d5c381dfe72b1d9bee2251ab10b03dd90941f5abe3fb6', '54486cd1ce114fa0ab099c40efa781a8', '5b8e530f30c13f2202b71539ce24a4a42a2a80bc66d968b800865c0b42e715cb']) assert.ok(!bytes.toString().includes(old))
})

for (const fault of ['old run', 'wrong target', 'wrong task', 'wrong authority', 'wrong protocol model', 'expired', 'total tokens', 'total money', 'billing hash', 'billing content', 'runner path', 'bundle hash'] as const) {
  it('formal generated/admission contract rejects before writes: ' + fault, () => {
    const options = inputs(path.join(tmpdir(), 'offline-formal-not-deployed/candidate'))
    if (fault === 'old run') { assert.throws(() => formalLiveIdentity(HISTORICAL_TEST_RUN)); return }
    if (fault === 'wrong target') { assert.throws(() => assertFormalLiveBindings(task, identity.versionRoot + '-r2', options.grant)); return }
    if (fault === 'wrong task') options.grant.taskId = 'CAUSETRAIL_JOINT_TEST_ONLY_' + runId
    if (fault === 'wrong authority') options.grant.authorityId = 'self-issued'
    if (fault === 'wrong protocol model') options.grant.roles.EXECUTOR.endpoint = 'https://ark.invalid/chat/completions'
    if (fault === 'expired') options.grant.expiresAt = '2020-01-01T00:00:00.000Z'
    if (fault === 'total tokens') options.grant.maxTokens = 20100
    if (fault === 'total money') options.grant.maxCostNanos = 30000
    if (fault === 'billing hash') options.billing.EXECUTOR = Buffer.from('{}')
    if (fault === 'billing content') { options.billing.EXECUTOR = Buffer.from('{}'); options.grant.roles.EXECUTOR.evidenceSha256 = hash('{}') }
    if (fault === 'runner path') options.contract.versionRoot += '-r2'
    if (fault === 'bundle hash') options.contract.files[0].sha256 = '0'.repeat(64)
    assert.throws(() => renderFormalPackage(options))
  })
}

it('formal fee rejects insufficient two-role worst-case budget before first request', () => {
  const grant = inputs('unused').grant
  grant.maxCostNanos = 48403
  assert.throws(() => parseBoundedTrialGrant(grant, task), /JOINT_BUDGET_INSUFFICIENT/)
  grant.maxCostNanos = 48404
  assert.equal(parseBoundedTrialGrant(grant, task).maxRequests, 2)
})

it('native credential wait: EOF/error remains first error; stalled dialogue times out; success closes timer OFFLINE', async () => {
  const first = new Error('OFFLINE_OWNER_EOF')
  await assert.rejects(boundedNativeWait(Promise.reject(first), 20), error => error === first)
  await assert.rejects(boundedNativeWait(new Promise(() => undefined), 2, 'TRIAL_NATIVE_CANDIDATE_CREDENTIAL_TIMEOUT'), /TRIAL_NATIVE_CANDIDATE_CREDENTIAL_TIMEOUT/)
  assert.equal(await boundedNativeWait(Promise.resolve('READY'), 1000), 'READY')
})

function offlineFixture(longWindow = false) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'causetrail-formal-contract-'))), output = path.join(root, 'run/candidate')
  const options = inputs(output)
  if (longWindow) {
    options.grant.expiresAt = new Date(Date.now() + 3 * 3600000).toISOString()
    for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
      options.grant.roles[role].billing.validUntil = new Date(Date.now() + 4 * 3600000).toISOString()
      options.billing[role] = Buffer.from(JSON.stringify(options.grant.roles[role].billing))
      options.grant.roles[role].evidenceSha256 = hash(options.billing[role])
    }
  }
  const files = renderFormalPackage(options)
  const get = (relative: string) => JSON.parse(files.get(relative)!.toString())
  const put = (relative: string, value: unknown) => files.set(relative, Buffer.from(JSON.stringify(value)))
  const scope = get(stage + 'SCOPE.json'), acl = get(stage + 'ACL_PLAN.json'), index = get(stage + 'FREEZE_INDEX.json'), binding = get(pkg + 'package-binding.json')
  scope.issuedAt = options.grant.issuedAt; scope.expiresAt = options.grant.expiresAt
  put(stage + 'SCOPE.json', scope)
  acl.scopeSha256 = hash(files.get(stage + 'SCOPE.json')!); put(stage + 'ACL_PLAN.json', acl)
  index.scopeSha256 = acl.scopeSha256; index.aclPlanSha256 = hash(files.get(stage + 'ACL_PLAN.json')!); put(stage + 'FREEZE_INDEX.json', index)
  Object.assign(binding.productionFreeze, { scopeSha256: acl.scopeSha256, aclPlanSha256: index.aclPlanSha256, freezeIndexSha256: hash(files.get(stage + 'FREEZE_INDEX.json')!) }); put(pkg + 'package-binding.json', binding)
  const fields = { TaskId: task.taskId, RunId: runId, IssuedAt: scope.issuedAt, ExpiresAt: scope.expiresAt, 'Version root': identity.versionRoot,
    'Freeze root': output, 'Package root': path.join(output, 'maintenance-package'), 'Deployment evidence output': path.join(output, 'deployment-evidence'),
    'SCOPE SHA256': acl.scopeSha256, 'ACL_PLAN SHA256': index.aclPlanSha256, 'FREEZE_INDEX SHA256': hash(files.get(stage + 'FREEZE_INDEX.json')!),
    'Joint authorization SHA256': scope.configurationSha256, 'Package binding SHA256': hash(files.get(pkg + 'package-binding.json')!),
    'Launcher SHA256': binding.files.launcher.sha256, 'Deployment script SHA256': binding.files.deployment.sha256,
    'DeploymentAccess.cs SHA256': binding.files.deploymentAccess.sha256, 'Automatic retries': '0', 'Paid model requests': '0' }
  const request = Buffer.from('OFFLINE_FIXTURE_NOT_AN_AUTHORIZATION' + String.fromCharCode(10) + Object.entries(fields).map(([name, value]) => '- ' + name + ': ' + value).join(String.fromCharCode(10)))
  files.set(stage + 'OFFLINE_REQUEST.md', request)
  put('CANDIDATE_MANIFEST.json', { status: 'REQUEST_ONLY_NOT_AUTHORIZED_OR_DEPLOYED', offlineFixture: true, taskId: task.taskId, runId,
    issuedAt: scope.issuedAt, expiresAt: scope.expiresAt, request: { path: path.join(output, stage, 'OFFLINE_REQUEST.md'), length: request.length, sha256: hash(request) },
    ...Object.fromEntries(Object.entries(binding.productionFreeze).filter(([key]) => ['scopeSha256', 'aclPlanSha256', 'freezeIndexSha256'].includes(key))),
    packageBindingSha256: fields['Package binding SHA256'], reviewIndexSha256: binding.reviewIndex.sha256,
    launcherSha256: binding.files.launcher.sha256, deploymentSha256: binding.files.deployment.sha256, helperSha256: binding.files.deploymentAccess.sha256 })
  const productionPolicyShape = { schema: 'causetrail.maintenance.policy.v2', enabled: false, executionMode: 'FORMAL_WINDOWS_JOINT_V1',
    runId, taskId: task.taskId, target: identity.versionRoot, runRoot: path.resolve('../outputs/formal-live-' + runId),
    jointAuthorizationSha256: scope.configurationSha256, approverSid: FORMAL_FEE_AUTHORITY }
  for (const [relative, bytes] of files) { const file = path.join(output, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes, { flag: 'wx' }) }
  mkdirSync(path.join(output, 'deployment-evidence'))
  const fixture = { environment: 'OFFLINE_ONLY_NOT_AUTHORIZATION', productionPolicyShape,
    policy: { ...productionPolicyShape, runRoot: path.dirname(output), keyId: 'offline-key-unused', hostId: 'offline-host', maintenanceSid: 'offline-maintainer' }, freezeRoot: output, requestSha256: hash(request) }
  writeFileSync(path.join(root, 'OFFLINE_FIXTURE.json'), JSON.stringify(fixture), { flag: 'wx' })
  return { root, output, fixture }
}

it('two-hour artifact conversion OFFLINE: config bytes unchanged, local review/path hashes rebound; no FormalFreeze', { skip: process.platform !== 'win32' }, () => {
  const sample = offlineFixture(true), next = path.join(path.dirname(sample.output), 'unfrozen-artifact')
  const before = readFileSync(path.join(sample.output, stage + 'code/joint-authorization.json'))
  const result = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('scripts/prepare-causetrail-jit-authorization-artifact.ps1'), '-FreezeRoot', sample.output, '-CandidateRoot', next, '-ValidityHours', '2'], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const manifest = JSON.parse(readFileSync(path.join(next, 'CANDIDATE_MANIFEST.json'), 'utf8'))
  assert.equal(manifest.status, 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED')
  assert.equal(Date.parse(manifest.expiresAt) - Date.parse(manifest.issuedAt), 7200000)
  const request = readFileSync(manifest.request.path, 'utf8')
  assert.ok(request.includes('- Maximum Controller/Candidate/Validator starts: 0/0/0'))
  assert.ok(!request.includes('- Maximum Controller/Candidate/Validator starts: 1/1/1'))
  assert.equal(JSON.parse(readFileSync(path.join(next, 'CANDIDATE_GATE.json'), 'utf8')).policyMaxHours, 2)
  assert.deepEqual(readFileSync(path.join(next, stage + 'code/joint-authorization.json')), before)
  const scope = JSON.parse(readFileSync(path.join(next, stage + 'SCOPE.json'), 'utf8'))
  const binding = JSON.parse(readFileSync(path.join(next, pkg + 'package-binding.json'), 'utf8'))
  assert.equal(scope.configurationSha256, hash(before)); assert.equal(binding.freezeRoot, next)
  assert.equal(binding.productionFreeze.scopeSha256, hash(readFileSync(path.join(next, stage + 'SCOPE.json'))))
  assert.equal(binding.reviewIndex.absolutePath, path.join(next, 'LAUNCH_REVIEW_INDEX.json'))
  assert.deepEqual(readdirSync(path.join(next, 'deployment-evidence')), [])
  writeFileSync(path.join(sample.root, 'ARTIFACT_TEST_RESULT.json'), JSON.stringify({ exitCode: result.status, formalFreeze: false, deployed: false, grade: 'PASS_OFFLINE' }))
  console.log('FORMAL_ARTIFACT_OFFLINE_EVIDENCE', sample.root)
})

for (const fault of ['none', 'fee authority', 'old policy', 'policy config hash', 'review config hash', 'billing bytes', 'deployment bytes', 'deployment scope paid', 'fee field type', 'fee extra field', 'mode downgrade', 'controller v2 with fee v1', 'token fields in fee scope'] as const) {
  it('WinPS51 actual generated package and maintenance context OFFLINE: ' + fault, { skip: process.platform !== 'win32', timeout: 30000 }, () => {
    const sample = offlineFixture()
    if (fault === 'fee authority') sample.fixture.policy.approverSid = 'wrong'
    if (fault === 'old policy') sample.fixture.policy.schema = 'causetrail.maintenance.policy.v1'
    if (fault === 'policy config hash') sample.fixture.policy.jointAuthorizationSha256 = '0'.repeat(64)
    if (fault === 'fee authority' || fault === 'old policy' || fault === 'policy config hash') writeFileSync(path.join(sample.root, 'OFFLINE_FIXTURE.json'), JSON.stringify(sample.fixture))
    const alter = (relative: string, change: (value: any) => void) => { const file = path.join(sample.output, relative), value = JSON.parse(readFileSync(file, 'utf8')); change(value); writeFileSync(file, JSON.stringify(value)) }
    if (fault === 'review config hash') alter('LAUNCH_REVIEW_INDEX.json', value => { value.jointAuthorizationSha256 = '0'.repeat(64) })
    if (fault === 'billing bytes') writeFileSync(path.join(sample.output, stage + 'code/billing-executor.json'), '{}')
    if (fault === 'deployment bytes') writeFileSync(path.join(sample.output, pkg + 'deploy-approved-joint-test-only.ps1'), 'throw "OFFLINE_CHANGED"')
    if (fault === 'deployment scope paid') alter(stage + 'SCOPE.json', value => { value.maximumPaidModelRequests = 2 })
    if (fault === 'fee field type') alter(stage + 'code/joint-authorization.json', value => { value.feeGrant.maxRequests = '2' })
    if (fault === 'fee extra field') alter(stage + 'code/joint-authorization.json', value => { value.feeGrant.allowRetry = true })
    if (fault === 'mode downgrade') alter(stage + 'SCOPE.json', value => { value.mode = 'WINDOWS_JOINT_TEST_ONLY_V1' })
    if (fault === 'controller v2 with fee v1') alter(stage + 'code/joint-authorization.json', value => { value.protocol = 'formal-joint-controller-v2' })
    if (fault === 'token fields in fee scope') alter(stage + 'SCOPE.json', value => { value.runtimeAuthorization.mode = 'TOKEN_V2' })
    const result = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('test/formal-live-contract.ps1'), '-FixtureRoot', sample.root], { encoding: 'utf8', windowsHide: true, timeout: 25000 })
    assert.equal(result.status, fault === 'none' ? 0 : 1, result.stdout + result.stderr)
    if (fault === 'none') assert.match(result.stdout, /PASS_OFFLINE_FORMAL_MAINTENANCE_CONTEXT/)
    else assert.match(result.stderr, /MAINTENANCE_/)
    assert.deepEqual(readdirSync(path.join(sample.output, 'deployment-evidence')), [])
    writeFileSync(path.join(sample.root, 'TEST_RESULT.json'), JSON.stringify({ fault, exitCode: result.status, stdout: result.stdout, stderr: result.stderr, grade: 'PASS_OFFLINE', dispatch: false }))
    console.log('FORMAL_OFFLINE_EVIDENCE', sample.root)
  })
}
