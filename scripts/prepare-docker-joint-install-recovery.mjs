// Fixed ordinary recovery build. No authorizations, namespace changes or deployment.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { checkDockerJointBootstrapPins } from './check-docker-joint-bootstrap-pins.mjs'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputs = path.resolve(source, '../outputs')
export const recoveryRoot = path.join(outputs, 'causetrail-install-recovery-binding-20261112')
export const originalRoot = path.join(outputs, 'causetrail-docker-version-binding-20261111/candidate-final')
const indexFile = path.join(path.dirname(originalRoot), 'CANDIDATE_FREEZE_INDEX.json')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const canonical = v => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v)
  ? '[' + v.map(canonical).join(',') + ']' : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
const encode = v => Buffer.from(canonical(v))
export function classifyInstallRecovery(state) {
  const blockers = []
  if (state.installations !== 'SAFE_PRESENT') blockers.push('FIXED_INITIALIZATION_AND_INDEPENDENT_READBACK_REQUIRED')
  if (state.controllerGrant !== 'ABSENT_VERIFIED') blockers.push('CONTROLLER_GRANT_FIXED_TARGET_OCCUPIED_OR_NOT_VERIFIED')
  if (state.bootstrapGrant !== 'ABSENT_VERIFIED') blockers.push('BOOTSTRAP_GRANT_FIXED_TARGET_OCCUPIED_OR_NOT_VERIFIED')
  if (state.replacementClaim !== 'ABSENT_VERIFIED') blockers.push('CONSUMED_REPLACEMENT_CLAIM_NO_REPLAY')
  return { state: blockers.length ? 'BLOCKED_CONTRACT_MIGRATION' : 'STILL_REQUIRES_NEW_EXPLICIT_PRODUCTION_AUTHORIZATION',
    blockers, authority: 'NONE', retryAllowed: false }
}
async function ordinary(filename) {
  let cursor = path.resolve(filename)
  while (cursor) {
    assert.ok(!(await lstat(cursor)).isSymbolicLink(), 'RECOVERY_REPARSE_REJECTED')
    const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent
  }
  const before = await lstat(filename)
  assert.ok(before.isFile() && before.nlink === 1, 'RECOVERY_REGULAR_SINGLE_LINK_REQUIRED')
  const bytes = await readFile(filename), after = await lstat(filename)
  assert.ok(before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs, 'RECOVERY_INPUT_CHANGED')
  return bytes
}
function replaceRoot(text, target) {
  for (const [a, b] of [[originalRoot, target], [originalRoot.replaceAll('\\', '\\\\'), target.replaceAll('\\', '\\\\')],
    [originalRoot.replaceAll('\\', '/'), target.replaceAll('\\', '/')]]) text = text.replaceAll(a, b)
  return text
}
export async function prepareInstallRecovery({ output = recoveryRoot } = {}) {
  assert.equal(output, recoveryRoot, 'RECOVERY_ONE_FIXED_OUTPUT_ONLY')
  await assert.rejects(lstat(output), { code: 'ENOENT' }, 'RECOVERY_OUTPUT_EXISTS_PRESERVE_NO_RETRY')
  const indexBytes = await ordinary(indexFile)
  assert.equal(digest(indexBytes), 'f83113b09c5e666cdd7ee1b9db04503d8c861e69d85b35042c0afc60743d102d')
  const originalIndex = JSON.parse(indexBytes), originals = new Map()
  for (const pin of originalIndex.files) {
    assert.ok(pin.path.startsWith(originalRoot + path.sep), 'RECOVERY_ORIGINAL_SCOPE_REJECTED')
    const bytes = await ordinary(pin.path)
    assert.equal(digest(bytes), pin.sha256, 'RECOVERY_ORIGINAL_PIN:' + pin.path)
    originals.set(path.relative(originalRoot, pin.path).replaceAll('\\', '/'), bytes)
  }
  const candidate = path.join(output, 'candidate'), data = new Map(originals), substitutions = new Map()
  const changed = []
  const json = key => JSON.parse(data.get(key))
  const put = (key, bytes) => {
    bytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    const previous = originals.get(key)
    data.set(key, bytes)
    if (previous && digest(previous) !== digest(bytes)) substitutions.set(digest(previous), digest(bytes))
    return digest(bytes)
  }
  const bootstrapKey = 'bootstrap-package/bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1'
  const reg = 'authority/Register-CauseTrailDockerJointAdmission.ps1'
  const manifestName = 'authority/docker-joint-task-deployment.json'
  const patchedRegistration = await ordinary(path.join(source, 'scripts/Register-CauseTrailDockerJointAdmission.review.ps1'))
  assert.equal(digest(patchedRegistration), '5d3c0566a5f5e7b2a07499588f5a91b00886549297665f15efcd9085f03bd0f4')
  const manifest = json('bootstrap-package/' + manifestName)
  manifest.registrationSha256 = digest(patchedRegistration)
  for (const prefix of ['bootstrap-package/', 'review-inputs/protected-review-package/']) {
    put(prefix + reg, patchedRegistration); put(prefix + manifestName, encode(manifest))
  }
  const reviewKey = 'review-inputs/FINAL_REVIEW_INDEX.json', review = json(reviewKey)
  for (const pin of review.files) {
    const bytes = data.get('review-inputs/' + pin.path)
    assert.ok(bytes, 'RECOVERY_REVIEW_FILE_MISSING')
    pin.sha256 = digest(bytes); pin.bytes = bytes.length
  }
  const reviewSha = put(reviewKey, encode(review))
  put('bootstrap-package/inputs/frozen-review-index.json', data.get(reviewKey))
  // The same immutable Controller/Worker/Installation/Request are copied, never rebuilt.
  const migrateKnown = text => {
    text = replaceRoot(text, candidate)
    for (const [a, b] of substitutions) text = text.replaceAll(a, b)
    return text
  }
  const preparer = 'tools/prepare-docker-joint-bootstrap.mjs'
  put(preparer, migrateKnown(originals.get(preparer).toString('utf8')))
  put('bootstrap-package/bootstrap-source/prepare-docker-joint-bootstrap.mjs', data.get(preparer))
  for (const key of ['bootstrap-package/inputs/reuse-policy-input.json', 'bootstrap-package/policies/controller-reuse-transition.json', 'bootstrap-package/POLICY_DIFF.json']) {
    put(key, replaceRoot(originals.get(key).toString('utf8'), candidate))
  }
  const oldBootstrap = originals.get(bootstrapKey).toString('utf8')
  const literal = oldBootstrap.match(/^\$script:BootstrapFixedPinsJson='((?:[^']|'')*)'\r?$/m)
  assert.ok(literal, 'RECOVERY_FIXED_PROFILE_REQUIRED')
  const profile = JSON.parse(literal[1].replaceAll("''", "'"))
  profile.packageRoot = path.join(candidate, 'bootstrap-package'); profile.reviewIndexSha256 = reviewSha
  profile.taskManifestSha256 = digest(encode(manifest))
  const bootstrapTemplate = await ordinary(path.join(source, 'scripts/Invoke-DockerJointAdmissionBootstrap.review.ps1'))
  assert.equal(digest(bootstrapTemplate), '561b130247e523cee48468f6bbb433e91fe80c8c4afa435b4e305d6c85238420')
  const entrySha = put(bootstrapKey, bootstrapTemplate.toString('utf8').replace("$script:BootstrapFixedPinsJson='__CAUSETRAIL_FIXED_PINS_JSON__'",
    "$script:BootstrapFixedPinsJson='" + canonical(profile).replaceAll("'", "''") + "'"))
  const planKey = 'bootstrap-package/BOOTSTRAP_PLAN.json', plan = json(planKey)
  plan.packageRoot = profile.packageRoot; plan.stablePackageRoot = path.join(profile.packageRoot, 'stable-review-package')
  plan.frozen.reviewIndexSha256 = reviewSha; plan.entrySha256 = entrySha; plan.entry.sha256 = entrySha
  plan.taskManifest.sha256 = profile.taskManifestSha256
  for (const p of plan.files) { const b = data.get('bootstrap-package/' + p.path); p.bytes = b.length; p.sha256 = digest(b) }
  for (const p of plan.protectedFiles) { const b = data.get('bootstrap-package/' + p.source); p.bytes = b.length; p.sha256 = digest(b) }
  for (const p of Object.values(plan.policyStages)) { const b = data.get('bootstrap-package/' + p.path); p.bytes = b.length; p.sha256 = digest(b) }
  const planSha = put(planKey, encode(plan))
  // Rebind the existing consumer/signers without allocating a new Claim/Grant
  // namespace. The consumed old Claim must still block production execution.
  const dependent = [...originals.keys()].filter(k => /^(?:tools|consumers)\/.+\.(?:ps1|mjs|ts)$/.test(k) && k !== preparer)
  const fixedSigner = await ordinary(path.join(outputs, 'causetrail-bootstrap-replacement-sddl-fix-20261112/signer-candidate/BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1'))
  assert.equal(digest(fixedSigner), '0dfb9910b290f4065ab30030102e2c1dc10d6d9ddd439b5f1a2cef8b0991239a')
  const dependencyInputs = new Map(dependent.map(k => [k, k === 'tools/BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1' ? fixedSigner : originals.get(k)]))
  let settled = false
  for (let iteration = 0; iteration < 16; iteration++) {
    let changes = 0
    for (const key of dependent) {
      const text = migrateKnown(dependencyInputs.get(key).toString('utf8'))
      const before = digest(data.get(key)); put(key, text)
      if (before !== digest(data.get(key))) changes++
    }
    if (!changes) { settled = true; break }
  }
  assert.ok(settled, 'RECOVERY_HASH_DEPENDENCY_DID_NOT_SETTLE_NO_FREEZE')
  const outer = await ordinary(path.join(source, 'scripts/Invoke-DockerJointInstallProcess.review.ps1'))
  put('tools/Invoke-DockerJointInstallProcess.review.ps1', outer)
  const disposition = classifyInstallRecovery({ installations: 'MISSING_REPORTED', controllerGrant: 'PUBLISHED_REPORTED', bootstrapGrant: 'PUBLISHED_REPORTED', replacementClaim: 'CONSUMED_REPORTED' })
  put('VERSION_BINDINGS.json', encode({ status: 'STATIC_CANDIDATE_NOT_AUTHORIZED_BLOCKED_CONTRACT_MIGRATION',
    deploymentId: plan.deploymentId, versionId: plan.frozen.versionId, originalFreezeIndexSha256: digest(indexBytes),
    planSha256: planSha, entrySha256: entrySha, unchangedInstallationDigest: plan.frozen.installationDigest,
    unchangedRequestDigest: plan.frozen.requestDigest, disposition, authorizationInherited: false, productionOperations: 0 }))
  // Detect stale raw pins in the actual downstream code, rather than stopping
  // at the first Signer error after a real signature has already been consumed.
  for (const key of dependent) for (const [oldHash, nextHash] of substitutions) {
    if (oldHash !== nextHash) assert.ok(!data.get(key).toString('utf8').includes(oldHash), 'RECOVERY_STALE_DIRECT_PIN:' + key + ':' + oldHash)
  }
  await mkdir(output)
  await cp(originalRoot, candidate, { recursive: true, force: false, errorOnExist: true })
  for (const [key, bytes] of data) {
    const old = originals.get(key)
    if (old && digest(old) === digest(bytes)) continue
    await writeFile(path.join(candidate, key), bytes, { flag: old ? 'w' : 'wx' })
    changed.push({ path: path.join(candidate, key), oldSha256: old ? digest(old) : null, sha256: digest(bytes), bytes: bytes.length })
  }
  const result = await checkDockerJointBootstrapPins({ planRoot: plan.packageRoot, planSha256: planSha })
  assert.equal(manifest.registrationSha256, digest(await ordinary(path.join(plan.packageRoot, reg))))
  for (const [key, bytes] of originals) {
    assert.equal(digest(await ordinary(path.join(originalRoot, key))), digest(bytes), 'RECOVERY_ORIGINAL_CHANGED')
    if (key.startsWith('bootstrap-package/stable-review-package/') || key.startsWith('review-inputs/stable-review-package/')) {
      assert.equal(digest(await ordinary(path.join(candidate, key))), digest(bytes), 'RECOVERY_IMMUTABLE_RUNTIME_REBUILT')
    }
  }
  const files = []
  for (const [key, bytes] of data) {
    assert.equal(digest(await ordinary(path.join(candidate, key))), digest(bytes), 'RECOVERY_FINAL_BYTES_CHANGED')
    files.push({ path: path.join(candidate, key), sha256: digest(bytes), bytes: bytes.length })
  }
  const freeze = { schema: 'causetrail.docker-joint.version-freeze-index.v1', status: 'STATIC_BINDINGS_PASS_EXECUTION_BLOCKED_CONTRACT_MIGRATION',
    selectedCandidate: candidate, deploymentId: plan.deploymentId, versionId: plan.frozen.versionId,
    planSha256: planSha, entrySha256: entrySha, files, changed, productionApproval: false, disposition, verification: result }
  await writeFile(path.join(output, 'CANDIDATE_FREEZE_INDEX.json'), encode(freeze), { flag: 'wx' })
  await writeFile(path.join(output, 'BUILD_RESULT.json'), encode({ ...result, candidateRoot: candidate,
    freezeIndexSha256: digest(encode(freeze)), changedFiles: changed.length, frozenFiles: files.length, disposition,
    protectedOperations: 0, privateKeyCalls: 0 }), { flag: 'wx' })
  return { ...result, candidateRoot: candidate, freezeIndexSha256: digest(encode(freeze)), changedFiles: changed.length, frozenFiles: files.length, disposition }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareInstallRecovery().then(r => console.log(JSON.stringify(r))).catch(e => { console.error(e); process.exitCode = 1 })
}
