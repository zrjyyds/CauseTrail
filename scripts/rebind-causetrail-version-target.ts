import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'

// Called only after the existing generator creates and copies a new candidate.
// No bundle build, request, signature, protected-path access or role execution.
const [candidateArg, packageArg, target] = process.argv.slice(2)
assert.ok(candidateArg && packageArg && target, 'REBIND_ARGUMENTS_REQUIRED')
const candidate = path.resolve(candidateArg), sourcePackage = path.resolve(packageArg)
const sourceFreeze = path.dirname(sourcePackage), runRoot = path.dirname(sourceFreeze)
const source = fileURLToPath(new URL('..', import.meta.url))
const runId = '7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6', taskId = 'CAUSETRAIL_JOINT_TEST_ONLY_' + runId
const previous = 'C:\\Program Files\\MiniCodeJointController\\versions\\joint-test-' + runId
assert.equal(target, previous + '-r2', 'SUCCESSOR_TARGET_NOT_APPROVED')
assert.notEqual(candidate, sourceFreeze, 'REBIND_MUST_USE_NEW_CANDIDATE')
assert.equal(path.dirname(candidate), runRoot, 'REBIND_OUTPUT_MUST_BE_RUN_SIBLING')
assert.ok(path.basename(candidate).startsWith('launcher-runtime-candidate-'), 'REBIND_OUTPUT_NAME_REJECTED')
assert.ok(!existsSync(path.join(candidate, 'CANDIDATE_BUILD_REPORT.json')), 'REBIND_CANDIDATE_ALREADY_FINALIZED')
assert.ok(!existsSync(path.join(candidate, 'TARGET_REBIND_REPORT.json')), 'REBIND_ALREADY_ATTEMPTED')
const stage = 'authorization-request-final', pkg = 'maintenance-package'
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const bytes = (root: string, relative: string) => readFileSync(path.join(root, relative))
const read = (root: string, relative: string) => {
  const text = bytes(root, relative).toString('utf8')
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
}
const hash = (root: string, relative: string) => digest(bytes(root, relative))
const changes: Array<{ path: string; beforeSha256: string; afterSha256: string; length: number }> = []
const inputs: Array<{ path: string; sha256: string; length: number }> = []
function write(relative: string, content: string | Buffer) {
  const filename = path.resolve(candidate, relative)
  assert.ok(filename.startsWith(candidate + path.sep), 'REBIND_WRITE_ESCAPE')
  assert.ok(!lstatSync(path.dirname(filename)).isSymbolicLink(), 'REBIND_REPARSE_PARENT')
  const beforeSha256 = existsSync(filename) ? digest(readFileSync(filename)) : 'NEW'
  if (beforeSha256 === digest(content)) return
  writeFileSync(filename, content, { flag: beforeSha256 === 'NEW' ? 'wx' : 'w' })
  changes.push({ path: relative, beforeSha256, afterSha256: digest(content), length: Buffer.byteLength(content) })
}
const json = (relative: string, value: unknown) => write(relative, JSON.stringify(value, null, 2) + '\n')
function pin(filename: string) {
  const content = readFileSync(filename)
  inputs.push({ path: filename, sha256: digest(content), length: content.length })
}
function relocate(value: any): any {
  if (typeof value === 'string') return value.split(previous).join(target)
  if (Array.isArray(value)) return value.map(relocate)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, relocate(item)]))
  return value
}
const scope = read(candidate, stage + '/SCOPE.json'), acl = read(candidate, stage + '/ACL_PLAN.json')
const index = read(candidate, stage + '/FREEZE_INDEX.json'), manifest = read(candidate, stage + '/code/assets.json')
const contract = read(candidate, stage + '/code/build-contract.json'), joint = read(candidate, stage + '/code/joint-authorization.json')
const binding = read(candidate, pkg + '/package-binding.json'), origin = read(sourceFreeze, pkg + '/package-binding.json')
for (const item of [scope, manifest, binding, index]) { assert.equal(item.taskId, taskId); assert.equal(item.runId, runId) }
for (const item of [scope, acl, manifest, contract, binding]) assert.equal(item.versionRoot, previous, 'SOURCE_TARGET_MISMATCH')
assert.equal(origin.reviewIndex.sha256, 'f9ddf666cc71ffeb9650792b5386f4d4096f417ba62e5b7dfa4babe9321dc837')
assert.equal(hash(runRoot, 'LAUNCH_REVIEW_INDEX.json'), origin.reviewIndex.sha256, 'HISTORICAL_REVIEW_CHANGED')
for (const entry of Object.values(origin.files) as Array<{ relative: string; sha256: string; length: number }>) {
  const content = bytes(sourcePackage, entry.relative)
  assert.equal(digest(content), entry.sha256); assert.equal(content.length, entry.length)
}
for (const [name, relative] of Object.entries({ scopeSha256: 'SCOPE.json', aclPlanSha256: 'ACL_PLAN.json', freezeIndexSha256: 'FREEZE_INDEX.json', assetsSha256: 'code/assets.json', buildContractSha256: 'code/build-contract.json', jointAuthorizationSha256: 'code/joint-authorization.json' })) {
  assert.equal(hash(candidate, stage + '/' + relative), origin.productionFreeze[name], 'SOURCE_BINDING_MISMATCH:' + name)
  pin(path.join(sourceFreeze, stage, relative))
}
assert.equal(scope.assets.length, 13); assert.equal(scope.initialFiles.length, 6); assert.equal(contract.inputs.length, 465)
for (const [directory, list] of [['code', scope.assets], ['initial', scope.initialFiles]] as const) {
  for (const entry of list) {
    const content = bytes(candidate, stage + '/' + directory + '/' + entry.path)
    assert.equal(digest(content), entry.sha256, 'SOURCE_FILE_MISMATCH:' + entry.path); assert.equal(content.length, entry.length)
    pin(path.join(sourceFreeze, stage, directory, entry.path))
  }
}
const session = 'control/' + runId + '/session', initial = stage + '/initial/' + session
const task = read(candidate, initial + '/task.json'), taskFreeze = read(candidate, initial + '/freeze.json')
assert.equal(taskFreeze.taskDigest, sha256Canonical(task)); assert.equal(manifest.taskDigest, sha256Canonical(task))
assert.equal(joint.deploymentDigest, sha256Canonical(manifest))
const oldRunner = createTTLRunner(pathToFileURL(path.join(previous, 'code/runtime/ttl-compiler.mjs')).href, true)
assert.equal(bytes(candidate, stage + '/code/runtime/ttl-runner.mjs').toString('utf8'), oldRunner, 'RUNNER_SOURCE_NOT_REPRODUCED')
assert.equal(bytes(candidate, initial + '/workspace/check.mjs').toString('utf8'), oldRunner)
assert.equal(hash(candidate, stage + '/candidate.ts'), joint.testOnly.candidateSha256)
assert.equal(joint.testOnly.snapshotSha256, sha256Canonical({ [manifest.sourceFile]: joint.testOnly.candidateSource, 'check.mjs': oldRunner }))
assert.equal(hash(candidate, stage + '/expected-input-snapshot.json'), joint.testOnly.snapshotSha256)

const runner = createTTLRunner(pathToFileURL(path.join(target, 'code/runtime/ttl-compiler.mjs')).href, true)
const runnerSha256 = digest(runner), newTask = relocate(task)
newTask.runnerSha256 = runnerSha256
write(stage + '/code/runtime/ttl-runner.mjs', runner); write(initial + '/workspace/check.mjs', runner)
json(initial + '/task.json', newTask)
json(initial + '/freeze.json', { ...taskFreeze, taskDigest: sha256Canonical(newTask), runnerSha256 })
const snapshot = canonicalJson({ [manifest.sourceFile]: joint.testOnly.candidateSource, 'check.mjs': runner })
write(stage + '/expected-input-snapshot.json', snapshot)
const newManifest = relocate(manifest), newContract = relocate(contract), newJoint = relocate(joint), newScope = relocate(scope)
for (const value of [newManifest, newContract]) {
  value.runnerSha256 = runnerSha256
  const entry = value.files.find((item: { path: string }) => item.path === 'runtime/ttl-runner.mjs')
  assert.ok(entry); entry.length = Buffer.byteLength(runner); entry.sha256 = runnerSha256
}
assert.deepEqual(newContract.inputs, contract.inputs, 'BUILD_INPUTS_MUST_NOT_CHANGE')
newManifest.taskDigest = sha256Canonical(newTask)
json(stage + '/code/assets.json', newManifest); json(stage + '/code/build-contract.json', newContract)
newJoint.deploymentDigest = sha256Canonical(newManifest)
newJoint.testOnly.snapshotSha256 = digest(snapshot)
// No inherited or newly issued authorization window in an unfrozen candidate.
newJoint.testOnly.issuedAt = null; newJoint.testOnly.expiresAt = null
json(stage + '/code/joint-authorization.json', newJoint)
newScope.issuedAt = null; newScope.expiresAt = null; newScope.status = 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED'
newScope.assets = newManifest.files; newScope.runnerSha256 = runnerSha256
newScope.deploymentDigest = newJoint.deploymentDigest; newScope.expectedSnapshotSha256 = digest(snapshot)
for (const entry of newScope.initialFiles) { const content = bytes(candidate, stage + '/initial/' + entry.path); entry.length = content.length; entry.sha256 = digest(content) }
newScope.manifestSha256 = hash(candidate, stage + '/code/assets.json')
newScope.buildContractSha256 = hash(candidate, stage + '/code/build-contract.json')
newScope.configurationSha256 = hash(candidate, stage + '/code/joint-authorization.json')
json(stage + '/SCOPE.json', newScope)
const newAcl = relocate(acl); newAcl.scopeSha256 = hash(candidate, stage + '/SCOPE.json')
assert.deepEqual(newAcl.rules, acl.rules, 'ACL_RULES_MUST_NOT_CHANGE')
json(stage + '/ACL_PLAN.json', newAcl)
Object.assign(index, { status: 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED', scopeSha256: newAcl.scopeSha256, aclPlanSha256: hash(candidate, stage + '/ACL_PLAN.json'), manifestSha256: newScope.manifestSha256, buildContractSha256: newScope.buildContractSha256, configurationSha256: newScope.configurationSha256, snapshotSha256: digest(snapshot) })
json(stage + '/FREEZE_INDEX.json', index)
const review = { schema: 'causetrail.next-run.review-index.v1', status: 'CANDIDATE_TARGET_REVIEW_ONLY', taskId, runId, versionRoot: target, previousVersionRoot: previous, historicalReviewIndexSha256: origin.reviewIndex.sha256, historicalFreezeDiscrepancy: 'NOT_VERIFIED_UNCHANGED', manifestSha256: newScope.manifestSha256, buildContractSha256: newScope.buildContractSha256, taskDigest: newManifest.taskDigest, runnerSha256, expectedSnapshotSha256: digest(snapshot) }
json('LAUNCH_REVIEW_INDEX.json', review)
binding.versionRoot = target; binding.offlineTestOutput = path.join(candidate, 'offline-test-output')
binding.historicalReviewIndex = origin.reviewIndex
binding.reviewIndex = { relativeToFreezeRoot: 'LAUNCH_REVIEW_INDEX.json', absolutePath: path.join(candidate, 'LAUNCH_REVIEW_INDEX.json'), sha256: hash(candidate, 'LAUNCH_REVIEW_INDEX.json'), consumer: 'deploy-approved-joint-test-only.ps1', resolutionBase: 'this freeze root' }
Object.assign(binding.productionFreeze, { scopeSha256: newAcl.scopeSha256, aclPlanSha256: index.aclPlanSha256, freezeIndexSha256: hash(candidate, stage + '/FREEZE_INDEX.json'), assetsSha256: newScope.manifestSha256, buildContractSha256: newScope.buildContractSha256, jointAuthorizationSha256: newScope.configurationSha256 })

let deployment = bytes(candidate, pkg + '/deploy-approved-joint-test-only.ps1').toString('utf8')
const rootLine = "$root = '" + previous + "'"
assert.equal(deployment.split(rootLine).length, 2, 'DEPLOYMENT_TARGET_ANCHOR_MISMATCH')
deployment = deployment.replace(rootLine, "$root = '" + target + "'")
const reviewLines = "    $indexFile=Join-Path $base 'LAUNCH_REVIEW_INDEX.json'\n    Require ((Hash $indexFile) -eq '" + origin.reviewIndex.sha256 + "') 'CURRENT_RUN_REVIEW_INDEX_CHANGED'\n    $index=Read-Json $indexFile"
assert.equal(deployment.split(reviewLines).length, 2, 'DEPLOYMENT_REVIEW_ANCHOR_MISMATCH')
const reviewCheckPath = path.join(source, 'scripts/causetrail-deployment-review-binding.ps1')
const reviewCheck = readFileSync(reviewCheckPath, 'utf8').replace(/\r\n/g, '\n').trimEnd()
// A callback preserves PowerShell regex anchors such as $' literally.
deployment = deployment.replace(reviewLines, () => [
  "    $historicalIndexFile=Join-Path $base 'LAUNCH_REVIEW_INDEX.json'",
  "    Require ((Hash $historicalIndexFile) -eq '" + origin.reviewIndex.sha256 + "') 'CURRENT_RUN_REVIEW_INDEX_CHANGED'",
  reviewCheck,
].join('\n'))
assert.ok(deployment.includes('$expectedProtected = '), 'INHERITANCE_FIX_REQUIRED')
write(pkg + '/deploy-approved-joint-test-only.ps1', deployment)
json(pkg + '/package-binding.json', binding) // generator next rebinds Launcher bytes and the three package hashes

for (const file of ['scripts/rebind-causetrail-version-target.ts', 'scripts/causetrail-deployment-review-binding.ps1', 'scripts/prepare-causetrail-launcher-runtime-candidate.ps1', 'src/multi-agent/real-model-coding-trial-task.ts', 'src/integration/supervisor-contract-v1/semantics.ts', 'package.json', 'package-lock.json']) pin(path.join(source, file))
function pinTool(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name)
    assert.ok(!entry.isSymbolicLink(), 'TOOL_REPARSE_REJECTED')
    if (entry.isDirectory()) pinTool(filename); else pin(filename)
  }
}
for (const name of ['tsx', 'esbuild', '@esbuild/win32-x64', 'get-tsconfig', 'resolve-pkg-maps']) pinTool(path.join(source, 'node_modules', name))
const deployedPaths = [...newScope.assets.map((item: { path: string }) => 'code/' + item.path), 'code/assets.json', 'code/joint-authorization.json', ...newScope.initialFiles.map((item: { path: string }) => item.path)]
const maxTargetPathLength = Math.max(...deployedPaths.map(relative => path.join(target, relative).length))
assert.ok(maxTargetPathLength < 240, 'SUCCESSOR_TARGET_PATH_TOO_LONG')
json('TARGET_REBIND_REPORT.json', { status: 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED', taskId, runId, previousVersionRoot: previous, versionRoot: target, sourceFreeze, sourcePackageBindingSha256: hash(sourcePackage, 'package-binding.json'), node: { path: process.execPath, version: process.version, sha256: digest(readFileSync(process.execPath)) }, inputs, changes, unchangedBundlePaths: ['src/multi-agent/controller.mjs', 'src/multi-agent/validator.mjs', 'runtime/ttl-compiler.mjs'], maxTargetPathLength, targetAbsent: 'NOT_VERIFIED_REQUIRES_SID1001', authorizationWindow: 'NOT_ISSUED', protectedWrites: 0, oldHistoricalDiscrepancy: 'NOT_VERIFIED_UNCHANGED' })
console.log('SUCCESSOR_CONTENT_REBOUND_NO_JIT')
