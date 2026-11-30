import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { pathToFileURL } from 'node:url'

const [candidate, original] = process.argv.slice(2)
assert.ok(candidate && original, 'CANDIDATE_AND_SOURCE_FREEZE_REQUIRED')
const evidence = mkdtempSync(path.join(os.tmpdir(), 'ct-r2-content-'))
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const file = (root: string, name: string) => readFileSync(path.join(root, name))
const json = (root: string, name: string) => {
  const text = file(root, name).toString('utf8')
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
}
const stage = 'authorization-request-final/', checks: Array<{ name: string; status: string }> = []
function check(name: string, body: () => void) { body(); checks.push({ name, status: 'PASS_OFFLINE' }); console.log('PASS_OFFLINE=' + name) }
let failure: string | undefined
const deployed: Array<{ path: string; length: number; sha256: string; sourceSha256: string; unchanged: boolean }> = []
try {
  const scope = json(candidate, stage + 'SCOPE.json'), oldScope = json(original, stage + 'SCOPE.json')
  const acl = json(candidate, stage + 'ACL_PLAN.json'), oldAcl = json(original, stage + 'ACL_PLAN.json')
  const binding = json(candidate, 'maintenance-package/package-binding.json'), index = json(candidate, stage + 'FREEZE_INDEX.json')
  const manifest = json(candidate, stage + 'code/assets.json'), contract = json(candidate, stage + 'code/build-contract.json')
  const joint = json(candidate, stage + 'code/joint-authorization.json'), review = json(candidate, 'LAUNCH_REVIEW_INDEX.json')
  const provenance = json(candidate, 'TARGET_REBIND_REPORT.json')
  const target = oldScope.versionRoot + '-r2', session = 'control/' + scope.runId + '/session/'
  const task = json(candidate, stage + 'initial/' + session + 'task.json'), frozen = json(candidate, stage + 'initial/' + session + 'freeze.json')
  check('same-Task-Run-exact-r2-target', () => {
    for (const item of [scope, manifest, binding, index, review, task]) { assert.equal(item.taskId, oldScope.taskId); assert.equal(item.runId, oldScope.runId) }
    for (const item of [scope, manifest, binding, acl, contract, review]) assert.equal(item.versionRoot, target)
    assert.equal(joint.sessionRoot, path.join(target, 'control', scope.runId, 'session'))
    assert.equal(task.sourcePath, path.join(joint.sessionRoot, 'workspace/src/ttl-cache.ts'))
    assert.equal(task.runnerPath, path.join(joint.sessionRoot, 'workspace/check.mjs'))
  })
  check('465-original-inputs-and-security-scope-unchanged', () => {
    assert.equal(contract.inputs.length, 465); assert.deepEqual(contract.inputs, json(original, stage + 'code/build-contract.json').inputs)
    assert.deepEqual(acl.rules, oldAcl.rules); assert.deepEqual(scope.aclRequirements, oldScope.aclRequirements)
    assert.deepEqual(scope.directoriesToCreate, oldScope.directoriesToCreate)
    assert.deepEqual(binding.boundaries, json(original, 'maintenance-package/package-binding.json').boundaries)
  })
  check('13-assets-and-6-initial-files-have-exact-length-and-hash', () => {
    assert.equal(scope.assets.length, 13); assert.equal(scope.initialFiles.length, 6)
    for (const [prefix, entries] of [['code/', scope.assets], ['initial/', scope.initialFiles]] as const) {
      for (const entry of entries) {
        const data = file(candidate, stage + prefix + entry.path)
        assert.equal(data.length, entry.length); assert.equal(hash(data), entry.sha256)
        const sourceSha256 = hash(file(original, stage + prefix + entry.path))
        deployed.push({ path: prefix === 'code/' ? prefix + entry.path : entry.path, length: data.length, sha256: hash(data), sourceSha256, unchanged: hash(data) === sourceSha256 })
      }
    }
    assert.deepEqual(scope.assets, manifest.files); assert.deepEqual(contract.files, manifest.files)
    for (const name of ['assets.json', 'joint-authorization.json']) {
      const data = file(candidate, stage + 'code/' + name), sourceSha256 = hash(file(original, stage + 'code/' + name))
      deployed.push({ path: 'code/' + name, length: data.length, sha256: hash(data), sourceSha256, unchanged: hash(data) === sourceSha256 })
    }
    assert.equal(deployed.length, 21); assert.equal(deployed.filter(item => item.unchanged).length, 15)
  })
  check('three-bundles-and-Node-byte-identical-no-rebuild', () => {
    for (const name of ['src/multi-agent/controller.mjs', 'src/multi-agent/validator.mjs', 'runtime/ttl-compiler.mjs', 'node.exe']) assert.deepEqual(file(candidate, stage + 'code/' + name), file(original, stage + 'code/' + name))
  })
  const runner = createTTLRunner(pathToFileURL(path.join(target, 'code/runtime/ttl-compiler.mjs')).href, true)
  check('runner-from-existing-source-task-freeze-and-snapshot-bind', () => {
    assert.equal(file(candidate, stage + 'code/runtime/ttl-runner.mjs').toString('utf8'), runner)
    assert.equal(file(candidate, stage + 'initial/' + session + 'workspace/check.mjs').toString('utf8'), runner)
    for (const item of [task, frozen, manifest, contract, scope, review]) assert.equal(item.runnerSha256, hash(runner))
    for (const item of [frozen, manifest, review]) assert.equal(item.taskDigest, sha256Canonical(task))
    assert.equal(frozen.sourceSha256, hash(file(candidate, stage + 'initial/' + session + 'workspace/src/ttl-cache.ts')))
    const snapshot = canonicalJson({ [manifest.sourceFile]: joint.testOnly.candidateSource, 'check.mjs': runner })
    assert.equal(file(candidate, stage + 'expected-input-snapshot.json').toString('utf8'), snapshot)
    for (const value of [joint.testOnly.snapshotSha256, index.snapshotSha256, scope.expectedSnapshotSha256, review.expectedSnapshotSha256]) assert.equal(value, hash(snapshot))
    assert.equal(joint.deploymentDigest, sha256Canonical(manifest)); assert.equal(scope.deploymentDigest, joint.deploymentDigest)
  })
  check('Scope-ACL-FREEZE-package-and-local-review-hash-bindings', () => {
    const hashes = { scopeSha256: hash(file(candidate, stage + 'SCOPE.json')), aclPlanSha256: hash(file(candidate, stage + 'ACL_PLAN.json')), freezeIndexSha256: hash(file(candidate, stage + 'FREEZE_INDEX.json')), assetsSha256: hash(file(candidate, stage + 'code/assets.json')), buildContractSha256: hash(file(candidate, stage + 'code/build-contract.json')), jointAuthorizationSha256: hash(file(candidate, stage + 'code/joint-authorization.json')) }
    for (const [name, value] of Object.entries(hashes)) assert.equal(binding.productionFreeze[name], value)
    assert.equal(acl.scopeSha256, hashes.scopeSha256); assert.equal(index.scopeSha256, hashes.scopeSha256); assert.equal(index.aclPlanSha256, hashes.aclPlanSha256)
    assert.equal(index.configurationSha256, hashes.jointAuthorizationSha256); assert.equal(scope.configurationSha256, hashes.jointAuthorizationSha256)
    for (const item of [index, scope, review]) { assert.equal(item.manifestSha256, hashes.assetsSha256); assert.equal(item.buildContractSha256, hashes.buildContractSha256) }
    assert.equal(binding.reviewIndex.absolutePath, path.join(candidate, 'LAUNCH_REVIEW_INDEX.json')); assert.equal(binding.reviewIndex.sha256, hash(file(candidate, 'LAUNCH_REVIEW_INDEX.json')))
    assert.equal(binding.historicalReviewIndex.sha256, hash(file(path.dirname(original), 'LAUNCH_REVIEW_INDEX.json')))
    assert.equal(review.historicalReviewIndexSha256, binding.historicalReviewIndex.sha256)
  })
  check('three-package-files-length-and-hash', () => {
    for (const entry of Object.values(binding.files) as Array<{ relative: string; length: number; sha256: string }>) {
      const data = file(candidate, 'maintenance-package/' + entry.relative); assert.equal(data.length, entry.length); assert.equal(hash(data), entry.sha256)
    }
  })
  check('no-old-target-in-runtime-content', () => {
    const oldPath = oldScope.versionRoot, oldUrl = pathToFileURL(oldPath + '/').href
    const withoutNew = (text: string) => text.split(target).join('').split(target.replaceAll(String.fromCharCode(92), String.fromCharCode(92).repeat(2))).join('').split(pathToFileURL(target + '/').href).join('')
    for (const item of deployed.filter(item => item.path !== 'code/node.exe')) {
      const relative = item.path.startsWith('code/') ? item.path : 'initial/' + item.path
      const text = withoutNew(file(candidate, stage + relative).toString('utf8'))
      assert.ok(!text.includes(oldPath) && !text.includes(oldPath.replaceAll(String.fromCharCode(92), String.fromCharCode(92).repeat(2))) && !text.includes(oldUrl), item.path)
    }
  })
  check('candidate-not-authorized-and-no-time-window-or-request', () => {
    assert.equal(scope.issuedAt, null); assert.equal(scope.expiresAt, null); assert.equal(joint.testOnly.issuedAt, null); assert.equal(joint.testOnly.expiresAt, null)
    assert.equal(binding.status, 'CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED'); assert.equal(readdirSync(path.join(candidate, stage)).filter(file => file.endsWith('.md')).length, 0)
    assert.deepEqual(readdirSync(path.join(candidate, 'deployment-evidence')), [])
  })
  check('all-recorded-rebinding-inputs-still-match', () => {
    for (const entry of provenance.inputs) { const data = readFileSync(entry.path); assert.equal(hash(data), entry.sha256, entry.path); assert.equal(data.length, entry.length) }
    assert.equal(provenance.node.sha256, '35b7c95a379beb606f5798ed83081690df13190077630b234163c6607aa4cc94')
  })
  check('same-parent-and-short-target-paths', () => {
    assert.equal(path.dirname(target), path.dirname(oldScope.versionRoot)); assert.ok(provenance.maxTargetPathLength < 240)
  })
} catch (error) { failure = error instanceof Error ? error.stack : String(error); process.exitCode = 1; console.error(failure) }
const report = { status: failure ? 'FAIL_OFFLINE' : 'PASS_OFFLINE', candidate, original, checks, deployed, failure, protectedWrites: 0, runtimeInvoked: false, targetAbsent: 'NOT_VERIFIED_REQUIRES_SID1001' }
writeFileSync(path.join(evidence, 'SUCCESSOR_CONTENT_TEST.json'), JSON.stringify(report, null, 2), { flag: 'wx' })
console.log('EVIDENCE=' + path.join(evidence, 'SUCCESSOR_CONTENT_TEST.json'))
console.log('PASS_COUNT=' + checks.length)
