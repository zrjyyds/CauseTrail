import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { formalLiveIdentity, formalLiveTask, assertFormalLiveBindings, HISTORICAL_TEST_RUN } from '../src/multi-agent/trial-formal-live.js'
import { parseFormalTrialGrant } from '../src/multi-agent/trial-live-consent.js'
import { FORMAL_TOKEN_LIMITS, isTokenTrialGrant } from '../src/multi-agent/trial-token-contract.js'
import { JOINT_CODE_FILES } from '../src/multi-agent/trial-joint-assets.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'

const source = fileURLToPath(new URL('..', import.meta.url)), lf = String.fromCharCode(10)
export const historicalRoot = path.resolve(source, '../outputs/next-safe-recovery-' + HISTORICAL_TEST_RUN)
export const r2Reference = path.join(historicalRoot, 'freeze-r2-sid1038-133bf813146241c5854971e032141596')
const stage = 'authorization-request-final/', pkg = 'maintenance-package/'
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + lf)
const json = (bytes: Buffer) => { const text = bytes.toString('utf8'); return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) }
type Pin = { path: string; length: number; sha256: string }
type Contract = { layout: string; versionRoot: string; files: Pin[]; inputs: { file: string; sha256: string }[]; [key: string]: unknown }

export function readFormalReference() {
  const pins: Record<string, string> = {
    'maintenance-package/deploy-approved-joint-test-only.ps1': 'b1d8e490d6fdc990e8898f1723ec22f10f9283e2a1658fd224c28096ba07c2c2',
    'maintenance-package/launch-approved-deployment.ps1': '17eb87f3dc2727bf20bf44c614767a0ba5f42a7b503a0efefa1ac1a450e2a628',
    'maintenance-package/DeploymentAccess.cs': '29583a6eeef03ae900056e53792996374cb86ca8d41723518c586dc2c3a784d7',
    'authorization-request-final/SCOPE.json': 'df1dc514999000a916ae9800ce6a2fdfd08f4566d71e7420914903ab9a4f7148',
    'authorization-request-final/ACL_PLAN.json': '945c37f2cbde36bb9f5c8a4a92c41f0ef2117efd09535cc258917b127b40b512',
  }
  const files = new Map<string, Buffer>()
  for (const [relative, digest] of Object.entries(pins)) {
    const bytes = readFileSync(path.join(r2Reference, relative))
    assert.equal(hash(bytes), digest, 'R2_REFERENCE_CHANGED:' + relative); files.set(relative, bytes)
  }
  return files
}

// Exact anchors fail closed if the reviewed R2 template changes. Historical
// byte checks, ACL/Authz implementation, cleanup and Dispatch guard remain.
export function renderFormalDeployment(reference: string, runId: string, runRoot: string, tokenMode = false): string {
  const identity = formalLiveIdentity(runId)
  let text = reference.replaceAll(String.fromCharCode(13), '')
  const replace = (before: string, after: string) => {
    assert.equal(text.split(before).length, 2, 'FORMAL_DEPLOYMENT_ANCHOR:' + before)
    text = text.replace(before, () => after)
  }
  replace("$runRoot = '" + historicalRoot + "'", "$runRoot = '" + runRoot + "'")
  replace('$base = $runRoot', "$base = '" + historicalRoot + "'")
  const oldTarget = path.win32.join('C:/Program Files/MiniCodeJointController/versions', 'joint-test-' + HISTORICAL_TEST_RUN + '-r2')
  replace("$root = '" + oldTarget + "'", "$root = '" + identity.versionRoot + "'")
  replace("$runId = '" + HISTORICAL_TEST_RUN + "'", "$runId = '" + runId + "'")
  replace("('CAUSETRAIL_JOINT_TEST_ONLY_'+$runId)", "('CAUSETRAIL_JOINT_LIVE_'+$runId)")
  replace("$scope.mode -ceq 'WINDOWS_JOINT_TEST_ONLY_V1'", "$scope.mode -ceq 'FORMAL_WINDOWS_JOINT_V1'")
  replace('$scope.expiresAt -ceq $config.testOnly.expiresAt', '[DateTimeOffset]::Parse($scope.expiresAt) -le [DateTimeOffset]::Parse($config.feeGrant.expiresAt)')
  replace('$contract.inputs.Count -eq 465', '$contract.inputs.Count -eq $scope.inputCount -and $scope.inputCount -gt 0')
  replace('$config.testOnly.maxPaidRequests -eq 0', tokenMode
    ? "$config.protocol -ceq 'formal-joint-controller-v2' -and $config.feeGrant.protocol -ceq 'formal-joint-token-grant-v2' -and $null -eq $config.PSObject.Properties['testOnly']"
    : "$config.feeGrant.maxRequests -eq 2 -and $null -eq $config.PSObject.Properties['testOnly']")
  if (!tokenMode) {
    replace("foreach($name in @('assets.json','joint-authorization.json'))", "foreach($name in @('assets.json','joint-authorization.json','billing-supervisor.json','billing-executor.json'))")
    replace('$files.Count -eq 21', '$files.Count -eq 23')
    replace('metadataFiles=2;', 'metadataFiles=4;')
  }
  replace('buildInputs=465;', 'buildInputs=$scope.inputCount;')
  assert.ok(text.includes('$expectedProtected = ') && !text.includes('$maintenanceAdmission.reviewIndexSha256'))
  return text
}

export function renderFormalPackage(options: { reference: Map<string, Buffer>; output: string; runId: string;
  contract: Contract; assets: Map<string, Buffer>; grant: unknown; billing?: Record<'SUPERVISOR' | 'EXECUTOR', Buffer> }) {
  const { reference, contract, assets, billing, runId } = options
  const identity = formalLiveIdentity(runId), task = formalLiveTask(runId, isTokenTrialGrant(options.grant) ? options.grant.limits : null)
  const grant = parseFormalTrialGrant(options.grant, task), tokenMode = isTokenTrialGrant(grant)
  assertFormalLiveBindings(task, identity.versionRoot, grant)
  if (!tokenMode) assert.equal(grant.maxTokens, 40192, 'FORMAL_TOKEN_SCOPE')
  assert.equal(contract.layout, 'JOINT_CODE_V1'); assert.equal(contract.versionRoot, identity.versionRoot)
  assert.equal(contract.files.length, JOINT_CODE_FILES.length)
  assert.equal(new Set(contract.files.map(pin => pin.path)).size, JOINT_CODE_FILES.length)
  assert.ok(contract.inputs.length > 0)
  const files = new Map<string, Buffer>()
  const saveJson = (relative: string, value: unknown) => files.set(relative, jsonBytes(value))
  const pin = (relative: string, name: string) => ({ path: name, length: files.get(relative)!.length, sha256: hash(files.get(relative)!) })
  for (const entry of contract.files) {
    assert.ok(JOINT_CODE_FILES.includes(entry.path)); const bytes = assets.get(entry.path)!
    assert.equal(bytes.length, entry.length); assert.equal(hash(bytes), entry.sha256)
    files.set(stage + 'code/' + entry.path, bytes)
  }
  const runner = createTTLRunner(pathToFileURL(path.join(identity.versionRoot, 'code/runtime/ttl-compiler.mjs')).href, true)
  assert.equal(assets.get('runtime/ttl-runner.mjs')!.toString('utf8'), runner, 'FORMAL_RUNNER_RELOCATION_REQUIRED')
  if (!tokenMode) for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    assert.ok(billing, 'FORMAL_V1_BILLING_REQUIRED')
    assert.equal(hash(billing[role]), grant.roles[role].evidenceSha256, 'FORMAL_BILLING_HASH')
    assert.equal(sha256Canonical(json(billing[role])), sha256Canonical(grant.roles[role].billing), 'FORMAL_BILLING_CONTENT')
    files.set(stage + 'code/billing-' + role.toLowerCase() + '.json', billing[role])
  }
  const oldScope = json(reference.get(stage + 'SCOPE.json')!), oldAcl = json(reference.get(stage + 'ACL_PLAN.json')!)
  const relocate = (value: any): any => typeof value === 'string' ? value.split(oldScope.versionRoot).join(identity.versionRoot).split(HISTORICAL_TEST_RUN).join(runId)
    : Array.isArray(value) ? value.map(relocate) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, relocate(item)])) : value
  const scope = relocate(oldScope), acl = relocate(oldAcl)
  const attempts = { A: runId + '-attempt-A', B: runId + '-attempt-B' }
  const manifest = { executionMode: 'FORMAL_WINDOWS_JOINT_V1', layout: 'JOINT_CODE_V1', versionRoot: identity.versionRoot,
    taskId: task.taskId, runId, taskDigest: sha256Canonical(task), attempts, sourceFile: 'src/ttl-cache.ts',
    runnerSha256: task.runnerSha256, files: contract.files, command: scope.command, budget: scope.budgets }
  const joint = { protocol: tokenMode ? 'formal-joint-controller-v2' : 'formal-joint-controller-v1', sessionRoot: identity.sessionRoot, deploymentDigest: sha256Canonical(manifest),
    feeGrant: grant, humanPolicy: 'EXPLICIT_TERMINAL_EACH_CHECKPOINT', maximumRuns: 1 }
  saveJson(stage + 'code/assets.json', manifest); saveJson(stage + 'code/build-contract.json', contract)
  saveJson(stage + 'code/joint-authorization.json', joint)
  const session = 'control/' + runId + '/session/'
  saveJson(stage + 'initial/' + session + 'task.json', task)
  saveJson(stage + 'initial/' + session + 'freeze.json', { taskDigest: sha256Canonical(task), sourceSha256: hash(task.initialSource), runnerSha256: task.runnerSha256 })
  files.set(stage + 'initial/' + session + 'workspace/src/ttl-cache.ts', Buffer.from(task.initialSource))
  files.set(stage + 'initial/' + session + 'workspace/check.mjs', Buffer.from(runner))
  for (const name of ['control/write-denial-probe.txt', 'evidence/write-denial-probe.txt']) files.set(stage + 'initial/' + name, Buffer.from('FORMAL_LIVE_READ_ONLY_SENTINEL' + lf))
  Object.assign(scope, { status: 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED', taskId: task.taskId, runId, mode: 'FORMAL_WINDOWS_JOINT_V1',
    issuedAt: null, expiresAt: null, assets: contract.files, runnerSha256: task.runnerSha256, deploymentDigest: joint.deploymentDigest,
    manifestSha256: hash(files.get(stage + 'code/assets.json')!), buildContractSha256: hash(files.get(stage + 'code/build-contract.json')!),
    configurationSha256: hash(files.get(stage + 'code/joint-authorization.json')!), inputCount: contract.inputs.length,
    runtimeAuthorization: tokenMode ? { mode: 'TOKEN_V2', authorityId: grant.authorityId, grantId: grant.grantId,
      limits: grant.limits, terminalConfirmationRequired: true, extensionAuthority: grant.extensionAuthority,
      counting: grant.riskAcceptance, protectedPolicySupport: 'NOT_INSTALLED_NOT_VERIFIED' }
      : { authorityId: grant.authorityId, grantId: grant.grantId, maxRequests: 2, maxTokens: grant.maxTokens,
        maxCostNanos: grant.maxCostNanos, currency: grant.currency, terminalConfirmationRequired: true },
    billingEvidence: tokenMode ? [] : ['supervisor', 'executor'].map(role => pin(stage + 'code/billing-' + role + '.json', 'billing-' + role + '.json')),
    initialFiles: [...files.keys()].filter(file => file.startsWith(stage + 'initial/')).map(file => pin(file, file.slice((stage + 'initial/').length))),
    forbidden: ['deployment role starts', 'deployment paid requests', 'unapproved runtime requests', 'existing-account changes', 'ancestor ACL/Owner changes', 'historical overwrite', 'retry', 'automatic start'] })
  delete scope.candidateSha256; delete scope.expectedSnapshotSha256
  scope.runtimeObjects.push(...(tokenMode ? ['session/run-budget-v2.jsonl', 'session/budget-extension-REQUEST_ID.json', 'evidence/run-report-' + runId + '.json']
    : ['session/SUPERVISOR_PHYSICAL_REQUEST_CLAIM', 'session/EXECUTOR_PHYSICAL_REQUEST_CLAIM']))
  saveJson(stage + 'SCOPE.json', scope)
  acl.scopeSha256 = hash(files.get(stage + 'SCOPE.json')!); saveJson(stage + 'ACL_PLAN.json', acl)
  const frozen = { taskId: task.taskId, runId, status: scope.status, scopeSha256: acl.scopeSha256,
    aclPlanSha256: hash(files.get(stage + 'ACL_PLAN.json')!), manifestSha256: scope.manifestSha256,
    buildContractSha256: scope.buildContractSha256, configurationSha256: scope.configurationSha256, assets: 13, inputs: scope.inputCount,
    candidateSource: 'FUTURE_EXECUTOR_RESPONSE_REQUIRES_HUMAN_REVIEW', realWindowsProcessesStarted: 0, paidRequests: 0 }
  saveJson(stage + 'FREEZE_INDEX.json', frozen)
  const history = { relativeToRunOutputRoot: 'LAUNCH_REVIEW_INDEX.json', absolutePath: path.join(historicalRoot, 'LAUNCH_REVIEW_INDEX.json'),
    sha256: 'f9ddf666cc71ffeb9650792b5386f4d4096f417ba62e5b7dfa4babe9321dc837' }
  saveJson('LAUNCH_REVIEW_INDEX.json', { schema: 'causetrail.formal-live.review.v1', status: scope.status,
    taskId: task.taskId, runId, versionRoot: identity.versionRoot, historicalReviewIndexSha256: history.sha256,
    historicalFreezeDiscrepancy: 'NOT_VERIFIED_UNCHANGED', taskDigest: manifest.taskDigest, runnerSha256: task.runnerSha256,
    manifestSha256: scope.manifestSha256, buildContractSha256: scope.buildContractSha256, jointAuthorizationSha256: scope.configurationSha256 })
  const deployment = renderFormalDeployment(reference.get(pkg + 'deploy-approved-joint-test-only.ps1')!.toString('utf8'), runId, path.dirname(options.output), tokenMode)
  files.set(pkg + 'deploy-approved-joint-test-only.ps1', Buffer.from(deployment))
  files.set(pkg + 'DeploymentAccess.cs', reference.get(pkg + 'DeploymentAccess.cs')!)
  const launcher = reference.get(pkg + 'launch-approved-deployment.ps1')!.toString('utf8'), prefix = "try{$e='"
  assert.ok(launcher.startsWith(prefix))
  const end = launcher.indexOf("';", prefix.length); assert.ok(end > prefix.length)
  const encoded = launcher.slice(prefix.length, end)
  assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), reference.get(pkg + 'deploy-approved-joint-test-only.ps1')!.toString('utf8'))
  files.set(pkg + 'launch-approved-deployment.ps1', Buffer.from(launcher.replace(encoded, Buffer.from(deployment).toString('base64'))))
  const packageFiles = Object.fromEntries(Object.entries({ launcher: 'launch-approved-deployment.ps1', deployment: 'deploy-approved-joint-test-only.ps1', deploymentAccess: 'DeploymentAccess.cs' }).map(([name, relative]) => [name, { relative, length: files.get(pkg + relative)!.length, sha256: hash(files.get(pkg + relative)!) }]))
  saveJson(pkg + 'package-binding.json', { schema: 'causetrail.formal-live.binding.v1', status: scope.status,
    taskId: task.taskId, runId, versionRoot: identity.versionRoot, packageRoot: path.join(options.output, 'maintenance-package'),
    freezeRoot: options.output, evidenceOutput: path.join(options.output, 'deployment-evidence'), maintenanceAuthority: 'CAUSETRAIL_HOST_MAINTENANCE_V1',
    reviewIndex: { relativeToFreezeRoot: 'LAUNCH_REVIEW_INDEX.json', absolutePath: path.join(options.output, 'LAUNCH_REVIEW_INDEX.json'), sha256: hash(files.get('LAUNCH_REVIEW_INDEX.json')!) },
    historicalReviewIndex: history, files: packageFiles, productionFreeze: { scopeSha256: frozen.scopeSha256, aclPlanSha256: frozen.aclPlanSha256,
      freezeIndexSha256: hash(files.get(stage + 'FREEZE_INDEX.json')!), assetsSha256: frozen.manifestSha256,
      buildContractSha256: frozen.buildContractSha256, jointAuthorizationSha256: frozen.configurationSha256, assets: 13, inputs: scope.inputCount },
    boundaries: { deploymentCount: 1, automaticRetries: 0, paidProviderRequests: 0, controllerStart: false, candidateStart: false, validatorStart: false } })
  saveJson('MAINTENANCE_POLICY_V2_SCOPE.json', { schema: 'causetrail.maintenance.policy.v2', enabled: false,
    executionMode: 'FORMAL_WINDOWS_JOINT_V1', taskId: task.taskId, runId, target: identity.versionRoot,
    runRoot: path.dirname(options.output), jointAuthorizationSha256: scope.configurationSha256,
    codeHashes: Object.fromEntries(['CauseTrail.Maintenance.psm1', 'invoke-causetrail-maintenance.ps1'].map(name => [name, hash(readFileSync(path.join(source, 'scripts', name)))])),
    instruction: 'Reviewed overlay only. Retain public trust anchor and principals; pin reviewed module bytes. Separate protected update required.' })
  saveJson('CANDIDATE_BUILD_REPORT.json', { status: scope.status, taskId: task.taskId, runId, target: identity.versionRoot,
    protectedWrites: 0, roleStarts: 0, paidRequests: 0, jitIssued: false, reference: r2Reference,
    sourceEvidence: 'REQUIRES_INDEPENDENT_BUILD_PROVENANCE_REVIEW',
    ...(tokenMode ? { tokenContract: grant.limits, requiredPolicy: 'PROTECTED_TOKEN_V2_SCOPE_AND_EXTENSION_PUBLIC_KEY_REVIEW_REQUIRED',
      resumeAfterRestart: 'BLOCKED_REQUIRES_REISSUED_TRUSTED_CAPABILITIES', nativeRepairLoop: 'CURRENT_SIGNED_HOST_SCOPE_SINGLE_APPLICATION' }
      : { billingSource: 'REQUIRES_INDEPENDENT_EXTERNAL_SOURCE_REVIEW' }),
    generatorInputs: ['scripts/prepare-causetrail-formal-live.ts', 'scripts/prepare-causetrail-jit-authorization-artifact.ps1', 'scripts/CauseTrail.Maintenance.psm1', 'scripts/invoke-causetrail-maintenance.ps1', 'src/multi-agent/trial-formal-live.ts', 'src/multi-agent/real-model-coding-trial-task.ts', 'src/multi-agent/trial-live-consent.ts', 'package.json', 'package-lock.json'].map(relative => ({ path: path.join(source, relative), sha256: hash(readFileSync(path.join(source, relative))) })),
    referenceInputs: [...reference].map(([relative, bytes]) => ({ path: path.join(r2Reference, relative), sha256: hash(bytes), length: bytes.length })),
    files: [...files.keys()].map(relative => pin(relative, relative)) })
  return files
}

async function main() {
  const [mode, outputArg, runId, assetsRoot, feeFile, supervisorBill, executorBill] = process.argv.slice(2)
  assert.ok(mode === '--task' || mode === '--candidate', 'USE --task OUTPUT RUN_ID OR --candidate OUTPUT RUN_ID ASSETS FEE SUPERVISOR_BILL EXECUTOR_BILL')
  const identity = formalLiveIdentity(runId), output = path.resolve(outputArg)
  const runRoot = path.resolve(source, '../outputs/formal-live-' + runId)
  assert.equal(path.dirname(output), runRoot, 'FORMAL_ORDINARY_RUN_OUTPUT_REQUIRED')
  assert.ok(!existsSync(output), 'FORMAL_OUTPUT_EXISTS')
  for (let cursor = path.dirname(output); cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    if (existsSync(cursor)) assert.ok(!lstatSync(cursor).isSymbolicLink(), 'FORMAL_OUTPUT_REPARSE')
  }
  let files: Map<string, Buffer>
  if (mode === '--task') files = new Map([['task-preview.json', jsonBytes(formalLiveTask(runId))], ['AUTHORIZATION_STATUS.json', jsonBytes({ ...identity,
    taskDigest: sha256Canonical(formalLiveTask(runId)), attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' },
    status: 'INPUT_PREPARATION_ONLY_NOT_AUTHORIZED', initialLimits: FORMAL_TOKEN_LIMITS,
    required: 'SID1032 current token v2 grant, per-endpoint context/output/usage mapping review, fixed budget (extensible=false, no key) or reviewed Ed25519 extension authority, protected policy support and terminal authorization' })]])
  else {
    assert.ok(assetsRoot && feeFile, 'FORMAL_REVIEWED_INPUTS_REQUIRED')
    const grant = json(readFileSync(feeFile))
    assert.ok(isTokenTrialGrant(grant) || (supervisorBill && executorBill), 'FORMAL_V1_BILLING_REQUIRED')
    const contract = json(readFileSync(path.join(assetsRoot, 'build-contract.json'))) as Contract
    assert.equal(contract.status, 'ORDINARY_ASSETS_ONLY_NOT_DEPLOYED')
    assert.equal(contract.nodeSha256, '35b7c95a379beb606f5798ed83081690df13190077630b234163c6607aa4cc94')
    for (const pin of contract.inputs) assert.equal(hash(readFileSync(path.resolve(source, pin.file))), pin.sha256, 'FORMAL_BUILD_SOURCE_CHANGED:' + pin.file)
    for (const required of ['src/multi-agent/trial-formal-live.ts', 'src/multi-agent/trial-live-consent.ts', 'src/multi-agent/trial-joint-readiness.ts']) assert.ok(contract.inputs.some(pin => pin.file === required), 'FORMAL_CURRENT_SOURCE_REQUIRED:' + required)
    files = renderFormalPackage({ reference: readFormalReference(), output, runId, contract,
      assets: new Map(contract.files.map(pin => [pin.path, readFileSync(path.join(assetsRoot, pin.path))])),
      grant, ...(isTokenTrialGrant(grant) ? {} : { billing: { SUPERVISOR: readFileSync(supervisorBill), EXECUTOR: readFileSync(executorBill) } }) })
  }
  // Deterministic checks precede the first output write. No protected mutation,
  // process startup, credential, network, approval, JIT or signature operation.
  mkdirSync(path.dirname(output), { recursive: true }); mkdirSync(output)
  for (const [relative, bytes] of files) { const file = path.join(output, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes, { flag: 'wx' }) }
  if (mode === '--candidate') mkdirSync(path.join(output, 'deployment-evidence'))
  console.log(mode === '--task' ? 'FORMAL_TASK_PREVIEW_NOT_AUTHORIZED' : 'FORMAL_CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED')
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
