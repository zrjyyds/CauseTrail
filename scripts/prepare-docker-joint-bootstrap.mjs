import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TextDecoder } from 'node:util'
import { BOOTSTRAP_PINS, parseStrictJson, migrateMaintenancePolicy } from './docker-joint-bootstrap-policy.mjs'
import { checkDockerJointBootstrapPins } from './check-docker-joint-bootstrap-pins.mjs'

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const projectRoot = path.dirname(sourceRoot), outputsRoot = path.join(projectRoot, 'outputs')
const frozenRoot = path.join(outputsRoot, 'causetrail-validator-first-error-fix-20261109')
const authorityRoot = 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1'
const controlRoot = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1'
export const BOOTSTRAP_PREPARATION_PINS = Object.freeze({
  reviewIndexSha256: '69c6bbcc93aceb575df841c7d298b1c27fc6c01b249fe864b7535a6a424d5b67',
  installationDigest: 'd211d457dc6a50d3db5ffa812c956d0e37d0b54a2f6730e549463922c3cbf54b',
  requestDigest: 'a9accade86b64e2e66ad0f7d430c7e7008f406d5677ce09ff2a681669007c6c2',
  versionId: 'docker-v1-admission-dea3ba514524576e',
  nodeSha256: '35b7c95a379beb606f5798ed83081690df13190077630b234163c6607aa4cc94',
})
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
    : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
const same = (left, right) => canonical(left) === canonical(right)
const clone = value => parseStrictJson(Buffer.from(canonical(value)))
function within(root, target) {
  const relative = path.relative(root, target)
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
async function ordinaryPath(filename, mayNotExist = false) {
  assert.ok(typeof filename === 'string' && path.isAbsolute(filename) && path.resolve(filename) === filename,
    'BOOTSTRAP_PREPARE_ABSOLUTE_PATH_REQUIRED')
  assert.ok(within(sourceRoot, filename) || within(outputsRoot, filename), 'BOOTSTRAP_PREPARE_ORDINARY_PROJECT_PATH_REQUIRED')
  let cursor = path.parse(filename).root
  for (const part of path.relative(cursor, filename).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    try { assert.ok(!(await lstat(cursor)).isSymbolicLink(), 'BOOTSTRAP_PREPARE_REPARSE_REJECTED') }
    catch (error) { if (mayNotExist && error.code === 'ENOENT') continue; throw error }
  }
  return filename
}
async function ordinaryFile(filename) {
  await ordinaryPath(filename)
  const before = await lstat(filename)
  assert.ok(before.isFile() && before.nlink === 1, 'BOOTSTRAP_PREPARE_REGULAR_SINGLE_LINK_REQUIRED')
  const bytes = await readFile(filename), after = await lstat(filename)
  assert.ok(before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeMs === after.mtimeMs && bytes.length === before.size, 'BOOTSTRAP_PREPARE_INPUT_CHANGED')
  return bytes
}
function requiredObject(value, reason) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), reason)
}
const sid = 'S-1-5-21-4275230604-61085315-700931950-'
const limitNames = ['maxRunTokens', 'maxSupervisorRequests', 'maxExecutorRequests', 'maxOutputTokensPerRequest',
  'maxAutomaticRetries', 'maxModelRequestDurationMs', 'maxRunDurationMs', 'maxToolExecutionDurationMs', 'maxValidatorDurationMs']

/** Pure input validation. It neither reads protected state nor grants authority. */
export function inspectBootstrapReviewInputs(oldPolicy, reusePolicy, approvalInput) {
  requiredObject(oldPolicy, 'BOOTSTRAP_OLD_POLICY_REQUIRED')
  requiredObject(reusePolicy, 'BOOTSTRAP_REUSE_POLICY_INPUT_REQUIRED')
  requiredObject(approvalInput, 'BOOTSTRAP_APPROVAL_INPUT_REQUIRED')
  assert.deepEqual(Object.keys(approvalInput).sort(), ['codingLimits', 'edKeyId', 'schema', 'selfTestEnabled'].sort(),
    'BOOTSTRAP_APPROVAL_INPUT_FIELDS_REJECTED')
  assert.equal(approvalInput.schema, 'causetrail.docker-joint.bootstrap-review-input.v1')
  assert.match(approvalInput.edKeyId, /^[A-Za-z0-9_-]{1,100}$/)
  assert.equal(typeof approvalInput.selfTestEnabled, 'boolean')
  requiredObject(approvalInput.codingLimits, 'BOOTSTRAP_CODING_LIMITS_REQUIRED')
  assert.deepEqual(Object.keys(approvalInput.codingLimits).sort(), [...limitNames].sort(), 'BOOTSTRAP_LIMIT_FIELDS_REJECTED')
  for (const name of limitNames) assert.ok(Number.isSafeInteger(approvalInput.codingLimits[name]) && approvalInput.codingLimits[name] >= 0,
    'BOOTSTRAP_EXACT_NUMERIC_LIMIT_REQUIRED')
  assert.equal(approvalInput.codingLimits.maxAutomaticRetries, 0)
  assert.ok(approvalInput.codingLimits.maxRunTokens > 0 && approvalInput.codingLimits.maxSupervisorRequests > 0
    && approvalInput.codingLimits.maxExecutorRequests > 0, 'BOOTSTRAP_CODING_LIMITS_NOT_SELF_TEST_LIMITS')
  assert.equal(reusePolicy.schema, 'causetrail.controller.reuse.policy.v1')
  assert.equal(reusePolicy.environment, 'PRODUCTION')
  assert.equal(reusePolicy.enabled, true)
  for (const name of ['keyId', 'hostId', 'publicKey', 'publicKeySha256', 'maintenanceSid', 'approverSid']) {
    assert.ok(Object.hasOwn(oldPolicy, name) && same(reusePolicy[name], oldPolicy[name]), 'BOOTSTRAP_REUSE_TRUST_ANCHOR_MISMATCH:' + name)
  }
  assert.equal(reusePolicy.maintenanceSid, sid + '1001')
  assert.equal(reusePolicy.approverSid, sid + '1032')
  assert.equal(reusePolicy.dailySid, sid + '1001')
  assert.equal(reusePolicy.readbackSid, sid + '1032')
  assert.equal(reusePolicy.stableDeploymentContext, 'STABLE_INSTALLATION_CONSUMER_V1')
  assert.deepEqual(Object.keys(reusePolicy.stableDeployment).sort(), ['installationDigest', 'packageRoot', 'requestDigest'])
  assert.equal(reusePolicy.stableDeployment.requestDigest, BOOTSTRAP_PREPARATION_PINS.requestDigest)
  assert.equal(reusePolicy.stableDeployment.installationDigest, BOOTSTRAP_PREPARATION_PINS.installationDigest)
  assert.equal(path.resolve(reusePolicy.stableDeployment.packageRoot), path.join(frozenRoot, 'stable-review-package'))
  assert.equal(reusePolicy.codeHashes['CauseTrail.Maintenance.psm1'], BOOTSTRAP_PINS.newModuleSha256)
  assert.equal(reusePolicy.codeHashes['invoke-causetrail-maintenance.ps1'], oldPolicy.codeHashes['invoke-causetrail-maintenance.ps1'])
  assert.ok(!Object.hasOwn(reusePolicy, 'dockerJointAdmission')
    || reusePolicy.dockerJointAdmission && same(reusePolicy.dockerJointAdmission, { enabled: false }),
  'BOOTSTRAP_TRANSITION_MUST_NOT_ENABLE_DOCKER_ADMISSION')
  return Object.freeze({ reusePolicy, approvalInput })
}

async function frozenInputs() {
  const reviewBytes = await ordinaryFile(path.join(frozenRoot, 'FINAL_REVIEW_INDEX.json'))
  assert.equal(sha(reviewBytes), BOOTSTRAP_PREPARATION_PINS.reviewIndexSha256, 'BOOTSTRAP_FROZEN_REVIEW_INDEX_MISMATCH')
  const review = parseStrictJson(reviewBytes), map = new Map()
  for (const pin of review.files) {
    const filename = path.resolve(frozenRoot, pin.path)
    assert.ok(within(frozenRoot, filename), 'BOOTSTRAP_FROZEN_PATH_ESCAPE')
    const bytes = await ordinaryFile(filename)
    assert.equal(bytes.length, pin.bytes, 'BOOTSTRAP_FROZEN_FILE_LENGTH_MISMATCH')
    assert.equal(sha(bytes), pin.sha256, 'BOOTSTRAP_FROZEN_FILE_HASH_MISMATCH')
    map.set(pin.path, { bytes, sha256: pin.sha256 })
  }
  return { review, reviewBytes, map }
}

export async function prepareDockerJointBootstrap(options = {}) {
  const { oldPolicyPath, reusePolicyPath, approvalInputPath, output } = options
  if (!oldPolicyPath) return Object.freeze({ status: 'POLICY_SOURCE_UNAVAILABLE', sourcePolicySha256: null,
    planSha256: null, protectedReads: 0, protectedWrites: 0,
    requiredPolicySha256: BOOTSTRAP_PINS.oldPolicySha256 })
  assert.ok(reusePolicyPath && approvalInputPath, 'BOOTSTRAP_REVIEWED_REUSE_AND_APPROVAL_INPUTS_REQUIRED')
  const oldPolicyBytes = await ordinaryFile(oldPolicyPath)
  assert.equal(sha(oldPolicyBytes), BOOTSTRAP_PINS.oldPolicySha256, 'BOOTSTRAP_OLD_POLICY_SHA256_MISMATCH')
  const reuseBytes = await ordinaryFile(reusePolicyPath), approvalBytes = await ordinaryFile(approvalInputPath)
  const oldPolicy = parseStrictJson(oldPolicyBytes), reusePolicy = parseStrictJson(reuseBytes), approvalInput = parseStrictJson(approvalBytes)
  inspectBootstrapReviewInputs(oldPolicy, reusePolicy, approvalInput)
  const frozen = await frozenInputs()
  const get = name => { const item = frozen.map.get(name); assert.ok(item, 'BOOTSTRAP_FROZEN_PIN_MISSING:' + name); return item.bytes }
  // Derive every installation consumer pin from the final reviewed bytes, not
  // a Bootstrap template from an earlier Controller build.
  const installationBytes = get('stable-review-package/installation.json')
  const requestBytes = get('stable-review-package/installation-request.json')
  const installationDigest = sha(installationBytes), requestDigest = sha(requestBytes)
  const installation = parseStrictJson(installationBytes), request = parseStrictJson(requestBytes)
  assert.equal(installationDigest, BOOTSTRAP_PREPARATION_PINS.installationDigest, 'BOOTSTRAP_FINAL_INSTALLATION_SHA_MISMATCH')
  assert.equal(requestDigest, BOOTSTRAP_PREPARATION_PINS.requestDigest, 'BOOTSTRAP_FINAL_REQUEST_SHA_MISMATCH')
  assert.equal(installation.versionId, BOOTSTRAP_PREPARATION_PINS.versionId, 'BOOTSTRAP_FINAL_INSTALLATION_VERSION_MISMATCH')
  assert.equal(request.versionId, installation.versionId, 'BOOTSTRAP_FINAL_REQUEST_VERSION_MISMATCH')
  assert.equal(request.installationDigest, installationDigest, 'BOOTSTRAP_FINAL_REQUEST_INSTALLATION_MISMATCH')
  assert.equal(request.target, installation.root, 'BOOTSTRAP_FINAL_INSTALLATION_TARGET_MISMATCH')
  const migration = migrateMaintenancePolicy({ oldPolicyBytes,
    oldModuleBytes: get('protected-review-package/inputs/CauseTrail.Maintenance.base.psm1'),
    newModuleBytes: get('protected-review-package/authority/CauseTrail.Maintenance.psm1'),
    oldWrapperBytes: get('protected-review-package/authority/invoke-causetrail-maintenance.ps1') })
  const sourceFiles = [
    ['Invoke-DockerJointAdmissionBootstrap.review.ps1', 'Invoke-DockerJointAdmissionBootstrap.ps1'],
    ['Initialize-CauseTrailDockerJointEdCustody.review.ps1', 'Initialize-CauseTrailDockerJointEdCustody.ps1'],
    ['docker-joint-custody-init.review.mjs', 'docker-joint-custody-init.mjs'],
    ['Read-DockerJointBootstrap.review.ps1', 'Read-DockerJointBootstrap.ps1'],
  ]
  const extras = new Map()
  for (const [filename, target] of sourceFiles) extras.set(target, await ordinaryFile(path.join(sourceRoot, 'scripts', filename)))
  const selfBytes = await ordinaryFile(fileURLToPath(import.meta.url))
  const policyGeneratorBytes = await ordinaryFile(path.join(sourceRoot, 'scripts/docker-joint-bootstrap-policy.mjs'))
  const pinCheckerBytes = await ordinaryFile(path.join(sourceRoot, 'scripts/check-docker-joint-bootstrap-pins.mjs'))
  if (!output) return Object.freeze({ status: 'PREPARE_READ_ONLY_VALIDATED', sourcePolicySha256: migration.sourceSha256,
    disabledOldPolicySha256: migration.disabledOld.sha256, migratedPolicySha256: migration.target.sha256,
    finalReusePolicySha256: null, planSha256: null, filesWritten: 0, protectedReads: 0, protectedWrites: 0,
    frozenInputsVerified: frozen.review.files.length, preservationProof: migration.preservationProof,
    requiresExplicitNewOutputDirectory: true })
  await ordinaryPath(output, true)
  assert.ok(within(outputsRoot, output), 'BOOTSTRAP_OUTPUT_MUST_BE_NEW_PROJECT_OUTPUT')
  try { await lstat(output); throw new Error('BOOTSTRAP_OUTPUT_ALREADY_EXISTS') }
  catch (error) { if (error.code !== 'ENOENT') throw error }

  const deploymentId = randomUUID(), artifacts = new Map(), protectedFiles = []
  function artifact(relative, bytes) {
    assert.ok(relative && !path.isAbsolute(relative) && !relative.split(/[\\/]/).includes('..'), 'BOOTSTRAP_ARTIFACT_PATH_REJECTED')
    assert.ok(!artifacts.has(relative), 'BOOTSTRAP_ARTIFACT_DUPLICATE')
    artifacts.set(relative, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))
    return { path: relative, sha256: sha(artifacts.get(relative)), bytes: artifacts.get(relative).length }
  }
  for (const [name, item] of frozen.map) {
    if (name.startsWith('stable-review-package/')) artifact(name, item.bytes)
    if (name.startsWith('protected-review-package/authority/')) {
      const relative = 'authority/' + name.slice('protected-review-package/authority/'.length)
      const pin = artifact(relative, item.bytes)
      if (!['CauseTrail.Maintenance.psm1', 'invoke-causetrail-maintenance.ps1'].includes(path.win32.basename(relative))) {
        protectedFiles.push({ ...pin, source: relative, target: path.win32.join(authorityRoot, path.win32.basename(relative)) })
      }
    }
  }
  const protectedEntry = path.win32.join(authorityRoot, 'Invoke-DockerJointAdmissionBootstrap.ps1')
  const manifestBytes = get('protected-review-package/authority/docker-joint-task-deployment.json')
  const manifest = parseStrictJson(manifestBytes)
  const fixedPins = {
    schema: 'causetrail.docker-joint.bootstrap-fixed-pins.v1', packageRoot: output, deploymentId,
    versionId: installation.versionId, installationDigest, requestDigest,
    reviewIndexSha256: sha(frozen.reviewBytes),
    sourcePolicySha256: sha(oldPolicyBytes), oldModuleSha256: sha(get('protected-review-package/inputs/CauseTrail.Maintenance.base.psm1')),
    newModuleSha256: sha(get('protected-review-package/authority/CauseTrail.Maintenance.psm1')),
    wrapperSha256: sha(get('protected-review-package/authority/invoke-causetrail-maintenance.ps1')),
    nodeSha256: sha(get('stable-review-package/code/node.exe')),
    controllerSha256: sha(get('stable-review-package/code/controller.mjs')),
    issuerSha256: sha(get('protected-review-package/authority/docker-joint-delegated-issuer.mjs')),
    actionSha256: sha(get('protected-review-package/authority/Invoke-CauseTrailDockerJointAdmission.ps1')),
    taskManifestSha256: sha(manifestBytes), sourceTaskXmlSha256: manifest.xmlSha256, taskSddl: manifest.sddl,
    initializerSha256: sha(extras.get('Initialize-CauseTrailDockerJointEdCustody.ps1')),
    readbackScriptSha256: sha(extras.get('Read-DockerJointBootstrap.ps1')),
    helperSha256: sha(extras.get('docker-joint-custody-init.mjs')), edKeyId: approvalInput.edKeyId,
  }
  const entryTemplate = new TextDecoder('utf-8', { fatal: true }).decode(extras.get('Invoke-DockerJointAdmissionBootstrap.ps1'))
  const fixedPinsAssignment = "$script:BootstrapFixedPinsJson='__CAUSETRAIL_FIXED_PINS_JSON__'"
  assert.equal(entryTemplate.split(fixedPinsAssignment).length, 2, 'BOOTSTRAP_FIXED_PIN_TEMPLATE_NOT_UNIQUE')
  const entryBytes = Buffer.from(entryTemplate.replace(fixedPinsAssignment,
    "$script:BootstrapFixedPinsJson='" + canonical(fixedPins).replaceAll("'", "''") + "'"))
  extras.set('Invoke-DockerJointAdmissionBootstrap.ps1', entryBytes)
  for (const [target, bytes] of extras) {
    const relative = target === 'Invoke-DockerJointAdmissionBootstrap.ps1' ? 'bootstrap-source/' + target : 'authority/' + target
    const pin = artifact(relative, bytes)
    if (target !== 'Invoke-DockerJointAdmissionBootstrap.ps1') protectedFiles.push({ ...pin, source: relative, target: path.win32.join(authorityRoot, target) })
  }
  const nodeBytes = get('stable-review-package/code/node.exe')
  assert.equal(sha(nodeBytes), BOOTSTRAP_PREPARATION_PINS.nodeSha256)
  const nodePin = artifact('authority/docker-joint-bootstrap-node.exe', nodeBytes)
  protectedFiles.push({ ...nodePin, source: nodePin.path, target: path.win32.join(authorityRoot, 'docker-joint-bootstrap-node.exe') })
  artifact('bootstrap-source/prepare-docker-joint-bootstrap.mjs', selfBytes)
  artifact('bootstrap-source/docker-joint-bootstrap-policy.mjs', policyGeneratorBytes)
  artifact('bootstrap-source/check-docker-joint-bootstrap-pins.mjs', pinCheckerBytes)
  artifact('inputs/frozen-review-index.json', frozen.reviewBytes)
  artifact('inputs/old-maintenance-module.raw.psm1', get('protected-review-package/inputs/CauseTrail.Maintenance.base.psm1'))
  artifact('inputs/old-maintenance-policy.raw.json', oldPolicyBytes)
  artifact('inputs/reuse-policy-input.json', reuseBytes)
  artifact('inputs/bootstrap-review-input.json', approvalBytes)
  const transition = clone(reusePolicy)
  transition.stableDeployment.packageRoot = path.join(output, 'stable-review-package')
  transition.dockerJointAdmission = { enabled: false }
  const policyStages = {
    disabledOld: artifact('policies/maintenance-disabled-old.json', migration.disabledOld.bytes),
    disabledUpdated: artifact('policies/maintenance-disabled-updated.json', migration.disabledMigrated.bytes),
    targetMaintenance: artifact('policies/maintenance-target.json', migration.target.bytes),
    transitionReuse: artifact('policies/controller-reuse-transition.json', canonical(transition)),
  }
  artifact('POLICY_DIFF.json', JSON.stringify({ sourceSha256: migration.sourceSha256, disabledOld: migration.disabledOld.diff,
    disabledUpdated: migration.disabledMigrated.diff, target: migration.target.diff, preservationProof: migration.preservationProof,
    reuseNewPolicyOnly: { packageRoot: { from: reusePolicy.stableDeployment.packageRoot, to: transition.stableDeployment.packageRoot },
      dockerJointAdmission: { enabled: false } } }, null, 2) + '\n')
  const plan = {
    schema: 'causetrail.docker-joint.bootstrap-plan.v1', deploymentId, createdAt: new Date().toISOString(),
    status: 'PREPARED_NO_AUTHORITY', sourcePolicySha256: migration.sourceSha256,
    oldModuleSha256: BOOTSTRAP_PINS.oldModuleSha256, newModuleSha256: BOOTSTRAP_PINS.newModuleSha256,
    wrapperSha256: oldPolicy.codeHashes['invoke-causetrail-maintenance.ps1'],
    entrySha256: sha(entryBytes),
    entry: { source: 'bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1', target: protectedEntry,
      sha256: sha(entryBytes), deployment: 'EXPLICIT_APPROVED_PREINSTALL_NOT_SELF_COPY' },
    runtime: { nodePath: path.win32.join(authorityRoot, 'docker-joint-bootstrap-node.exe'), nodeSha256: nodePin.sha256,
      helperPath: path.win32.join(authorityRoot, 'docker-joint-custody-init.mjs'), helperSha256: sha(extras.get('docker-joint-custody-init.mjs')) },
    frozen: { reviewIndexSha256: fixedPins.reviewIndexSha256, installationDigest,
      requestDigest, versionId: installation.versionId },
    policyStages, protectedFiles, stablePackageRoot: path.join(output, 'stable-review-package'),
    stableTarget: path.win32.join('C:\\Program Files\\MiniCodeJointController\\versions', 'controller-' + BOOTSTRAP_PREPARATION_PINS.versionId),
    custody: { initializerSha256: sha(extras.get('Initialize-CauseTrailDockerJointEdCustody.ps1')) },
    independentReadback: { scriptPath: path.win32.join(authorityRoot, 'Read-DockerJointBootstrap.ps1'),
      scriptSha256: sha(extras.get('Read-DockerJointBootstrap.ps1')) },
    packageRoot: output, reuseInputDigest: sha(reuseBytes), approvalInputDigest: sha(approvalBytes),
    codingLimits: approvalInput.codingLimits,
    ed: { keyId: approvalInput.edKeyId, privatePath: path.win32.join(controlRoot, 'keys/docker-joint-delegated-ed25519.pem'),
      freshInitialization: true, existingKeyAction: 'STOP_NO_OVERWRITE', publicKey: null },
    taskManifest: { source: 'authority/docker-joint-task-deployment.json', sha256: sha(manifestBytes),
      sourceXmlSha256: manifest.xmlSha256, requiredSddl: manifest.sddl, registeredXmlSha256: null, registeredSecuritySha256: null },
    dockerAdmissionBase: { schema: 'causetrail.docker-joint.admission-policy.v1', taskName: '\\CauseTrail\\DockerJointAdmissionV1',
      activeGrantRoot: path.win32.join(controlRoot, 'approvals/docker-joint-active'), readbackRoot: path.win32.join(controlRoot, 'independent-readbacks'),
      receiptsRoot: path.win32.join(controlRoot, 'run-receipts'), actionPath: path.win32.join(authorityRoot, 'Invoke-CauseTrailDockerJointAdmission.ps1'),
      actionSha256: manifest.actionSha256, limits: approvalInput.codingLimits,
      revocationPublication: { schema: 'causetrail.docker-joint.revocation-publication-policy.v1',
        writerContract: 'FIXED_PUBLICATION_FIRST_V1', enabled: false, migrationReadbackSha256: null },
      delegation: { schema: 'causetrail.docker-joint.delegation-policy.v1', taskGrantRoot: path.win32.join(controlRoot, 'task-grants'),
        requestRoot: path.win32.join(controlRoot, 'task-requests'), issuerScriptPath: path.win32.join(authorityRoot, 'docker-joint-delegated-issuer.mjs'),
        issuerScriptSha256: sha(get('protected-review-package/authority/docker-joint-delegated-issuer.mjs')),
        issuerNodePath: path.win32.join('C:\\Program Files\\MiniCodeJointController\\versions\\controller-' + BOOTSTRAP_PREPARATION_PINS.versionId, 'node.exe'),
        issuerNodeSha256: BOOTSTRAP_PREPARATION_PINS.nodeSha256, privateKeyPath: path.win32.join(controlRoot, 'keys/docker-joint-delegated-ed25519.pem'),
        selfTestEnabled: approvalInput.selfTestEnabled, issuer: null } },
    stages: ['VERIFY_EXPECTED_STATE', 'DISABLE_OLD_POLICY_AND_LOCK', 'MIGRATE_MODULE_AND_CODE_PINS', 'INSTALL_FIXED_FILES_AND_DIRECTORIES',
      'INITIALIZE_FIXED_ED_CUSTODY', 'WRITE_REUSE_ONLY_TRANSITION', 'CONSUME_EXISTING_RSA_INSTALLATION_GRANT',
      'REGISTER_FIXED_TASK_CREATE_ONLY', 'WAIT_INDEPENDENT_TASK_AND_REVOCATION_READBACK', 'SEPARATELY_AUTHORIZED_FINALIZE',
      'WAIT_INDEPENDENT_INSTALLATION_READBACK_PUBLICATION'],
    stage1Stop: 'WAIT_INDEPENDENT_TASK_READBACK', finalReusePolicySha256: null,
    finalizeAuthorization: { separateRSAEnvelopeRequired: true, binds: ['deploymentId', 'planSha256', 'finalReusePolicySha256',
      'actualEdPublicKeySha256', 'actualTaskXmlSha256', 'actualTaskSecuritySha256', 'revocationMigrationReadbackSha256'],
      neverUseSourceXmlHashAsRegisteredPin: true },
    protectedReads: 0, protectedWrites: 0, signed: false, productionKeyCreated: false, taskRegistered: false,
    authorityPublished: false, formalAcceptance: 'NOT_VERIFIED',
    files: [...artifacts].map(([filename, bytes]) => ({ path: filename, bytes: bytes.length, sha256: sha(bytes) })),
  }
  const planBytes = Buffer.from(canonical(plan)), planSha256 = sha(planBytes)
  artifact('BOOTSTRAP_PLAN.json', planBytes)
  const index = [...artifacts].map(([filename, bytes]) => ({ path: filename, bytes: bytes.length, sha256: sha(bytes) }))
  await mkdir(output, { recursive: false })
  for (const [name, bytes] of artifacts) {
    const filename = path.join(output, name)
    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, bytes, { flag: 'wx' })
  }
  await writeFile(path.join(output, 'BOOTSTRAP_PACKAGE_INDEX.json'), JSON.stringify({ schema: 'causetrail.docker-joint.bootstrap-package-index.v1',
    status: 'REVIEW_INPUTS_ONLY_NOT_AUTHORITY', planSha256, files: index }, null, 2) + '\n', { flag: 'wx' })
  const fixedPinCheck = await checkDockerJointBootstrapPins({ planRoot: output, planSha256 })
  await writeFile(path.join(output, 'FIXED_PIN_CHECK_RESULT.json'), JSON.stringify(fixedPinCheck, null, 2) + '\n', { flag: 'wx' })
  return Object.freeze({ status: 'BOOTSTRAP_PREPARED_REQUIRES_INDEPENDENT_AUTHORIZATION', output, deploymentId,
    sourcePolicySha256: migration.sourceSha256, planSha256, files: index.length, finalReusePolicySha256: null,
    protectedReads: 0, protectedWrites: 0, signed: false, fixedPinCheck: fixedPinCheck.status })
}

/** Prepare actual post-install bytes for a separate independent RSA approval.
 * Exported observations are data: production FINALIZE rechecks their protected
 * provenance, the actual Scheduler object, journal and already consumed plan. */
export function inspectBootstrapFinalizationEvidence(plan, planSha256, { publicBytes, xmlBytes, sddlBytes, independentBytes, migrationBytes }) {
  const publicKey = parseStrictJson(publicBytes)
  assert.deepEqual(Object.keys(publicKey).sort(), ['keyId', 'publicKeySha256', 'publicKeySpki'])
  assert.equal(publicKey.keyId, plan.ed.keyId)
  const key = createPublicKey(publicKey.publicKeySpki)
  assert.equal(key.asymmetricKeyType, 'ed25519')
  assert.equal(sha(key.export({ type: 'spki', format: 'der' })), publicKey.publicKeySha256, 'BOOTSTRAP_FINALIZE_ED_PUBLIC_PIN_REJECTED')
  const decoder = new TextDecoder('utf-8', { fatal: true }), xml = decoder.decode(xmlBytes), sddl = decoder.decode(sddlBytes)
  assert.ok(xml.length > 0 && sddl.length > 0 && !xml.includes('\0') && !sddl.includes('\0'), 'BOOTSTRAP_ACTUAL_TASK_RAW_TEXT_REQUIRED')
  assert.ok(xml.includes('DockerJointAdmissionV1') && xml.includes('Invoke-CauseTrailDockerJointAdmission.ps1'), 'BOOTSTRAP_ACTUAL_TASK_IDENTITY_REQUIRED')
  const independent = parseStrictJson(independentBytes), migration = parseStrictJson(migrationBytes)
  const xmlSha256 = sha(xmlBytes), sddlSha256 = sha(sddlBytes), migrationSha256 = sha(migrationBytes)
  assert.ok(independent.readbackSid === sid + '1032' && independent.deploymentId === plan.deploymentId
    && independent.planSha256 === planSha256 && independent.allExistingRevocationsPublished === true
    && independent.taskXmlSha256 === xmlSha256 && independent.taskSecuritySha256 === sddlSha256
    && independent.actualEdPublicKeySha256 === publicKey.publicKeySha256
    && independent.revocationMigrationSha256 === migrationSha256 && independent.stateSnapshotDigest === migration.stateSnapshotDigest,
  'BOOTSTRAP_FINALIZE_MATCHING_INDEPENDENT_TASK_READBACK_REQUIRED')
  assert.ok(migration.schema === 'causetrail.docker-joint.revocation-migration-readback.v1'
    && migration.readbackSid === sid + '1032' && migration.allExistingRevocationsPublished === true
    && /^[a-f0-9]{64}$/.test(migration.stateSnapshotDigest)
    && migration.writerContract === 'FIXED_PUBLICATION_FIRST_V1', 'BOOTSTRAP_FINALIZE_REAL_REVOCATION_READBACK_REQUIRED')
  return Object.freeze({ publicKey, xmlSha256, sddlSha256, migrationSha256 })
}

export async function prepareDockerJointBootstrapFinalize({ planRoot, planSha256, observationInputPath, output }) {
  await ordinaryPath(planRoot)
  assert.match(planSha256, /^[a-f0-9]{64}$/)
  const planBytes = await ordinaryFile(path.join(planRoot, 'BOOTSTRAP_PLAN.json'))
  assert.equal(sha(planBytes), planSha256, 'BOOTSTRAP_FINALIZE_PLAN_SHA_MISMATCH')
  const plan = parseStrictJson(planBytes)
  assert.equal(plan.schema, 'causetrail.docker-joint.bootstrap-plan.v1')
  assert.equal(plan.status, 'PREPARED_NO_AUTHORITY')
  assert.equal(plan.sourcePolicySha256, BOOTSTRAP_PINS.oldPolicySha256)
  assert.equal(plan.newModuleSha256, BOOTSTRAP_PINS.newModuleSha256)
  for (const pin of plan.files) {
    const filename = path.resolve(planRoot, pin.path)
    assert.ok(within(planRoot, filename), 'BOOTSTRAP_FINALIZE_PLAN_PATH_ESCAPE')
    const bytes = await ordinaryFile(filename)
    assert.equal(bytes.length, pin.bytes); assert.equal(sha(bytes), pin.sha256, 'BOOTSTRAP_FINALIZE_INPUT_DRIFT')
  }
  const oldBytes = await ordinaryFile(path.join(planRoot, 'inputs/old-maintenance-policy.raw.json'))
  assert.equal(sha(oldBytes), BOOTSTRAP_PINS.oldPolicySha256)
  const oldPolicy = parseStrictJson(oldBytes)
  const observation = parseStrictJson(await ordinaryFile(observationInputPath))
  const taskPaths = Object.hasOwn(observation, 'taskXmlPath') || Object.hasOwn(observation, 'taskSddlPath')
  assert.deepEqual(Object.keys(observation).sort(), ['schema', 'edPublicPath',
    'independentReadbackPath', 'revocationMigrationPath', 'approvalId', 'issuedAt', 'expiresAt',
    ...(taskPaths ? ['taskXmlPath', 'taskSddlPath'] : [])].sort(), 'BOOTSTRAP_FINALIZE_OBSERVATION_FIELDS_REJECTED')
  assert.equal(observation.schema, 'causetrail.docker-joint.bootstrap-finalize-review-input.v1')
  assert.match(observation.approvalId, /^[a-f0-9]{32}$/)
  const issued = Date.parse(observation.issuedAt), expires = Date.parse(observation.expiresAt), now = Date.now()
  assert.ok(Number.isFinite(issued) && Number.isFinite(expires) && issued <= now && now < expires
    && expires - issued <= 8 * 3600000, 'BOOTSTRAP_FINALIZE_FRESH_REVIEW_WINDOW_REQUIRED')
  const publicBytes = await ordinaryFile(observation.edPublicPath)
  const independentBytes = await ordinaryFile(observation.independentReadbackPath)
  const independent = parseStrictJson(independentBytes)
  assert.ok(typeof independent.taskXml === 'string' && typeof independent.taskSecuritySddl === 'string', 'BOOTSTRAP_READBACK_RAW_TASK_TEXT_REQUIRED')
  const xmlBytes = taskPaths ? await ordinaryFile(observation.taskXmlPath) : Buffer.from(independent.taskXml)
  const sddlBytes = taskPaths ? await ordinaryFile(observation.taskSddlPath) : Buffer.from(independent.taskSecuritySddl)
  assert.ok(xmlBytes.equals(Buffer.from(independent.taskXml)) && sddlBytes.equals(Buffer.from(independent.taskSecuritySddl)), 'BOOTSTRAP_TASK_EXPORT_DIFFERS_FROM_INDEPENDENT_READBACK')
  const migrationBytes = await ordinaryFile(observation.revocationMigrationPath)
  const { publicKey, xmlSha256, sddlSha256, migrationSha256 } = inspectBootstrapFinalizationEvidence(plan, planSha256,
    { publicBytes, xmlBytes, sddlBytes, independentBytes, migrationBytes })
  const transitionBytes = await ordinaryFile(path.join(planRoot, plan.policyStages.transitionReuse.path))
  assert.equal(sha(transitionBytes), plan.policyStages.transitionReuse.sha256)
  const final = parseStrictJson(transitionBytes), base = clone(plan.dockerAdmissionBase)
  base.enabled = true; base.taskXmlSha256 = xmlSha256; base.taskSecuritySha256 = sddlSha256
  base.revocationPublication.enabled = true; base.revocationPublication.migrationReadbackSha256 = migrationSha256
  base.delegation.enabled = true; base.delegation.issuer = publicKey
  final.dockerJointAdmission = base
  const finalBytes = Buffer.from(canonical(final)), finalReusePolicySha256 = sha(finalBytes)
  const payload = { schema: 'causetrail.docker-joint.bootstrap-grant.v1', purpose: 'DOCKER_JOINT_BOOTSTRAP_ONCE_V1',
    phase: 'FINALIZE', environment: 'PRODUCTION', deploymentId: plan.deploymentId, planSha256,
    entrySha256: plan.entrySha256, hostId: oldPolicy.hostId, keyId: oldPolicy.keyId, maximumUses: 1,
    decision: 'APPROVE', approvalId: observation.approvalId, issuedAt: observation.issuedAt, expiresAt: observation.expiresAt,
    finalReusePolicySha256, independentReadbackSha256: sha(independentBytes), taskXmlSha256: xmlSha256,
    taskSecuritySha256: sddlSha256, revocationMigrationSha256: migrationSha256, actualEdPublicKeySha256: publicKey.publicKeySha256 }
  if (!output) return Object.freeze({ status: 'FINALIZE_REVIEW_INPUTS_VALIDATED_NOT_SIGNED', planSha256,
    finalReusePolicySha256, independentReadbackSha256: sha(independentBytes), taskXmlSha256: xmlSha256,
    taskSecuritySha256: sddlSha256, revocationMigrationSha256: migrationSha256, filesWritten: 0, protectedReads: 0, protectedWrites: 0 })
  assert.equal(output, path.join(planRoot, 'finalize'), 'BOOTSTRAP_FINALIZE_OUTPUT_MUST_BE_NEW_PLAN_FINALIZE_DIRECTORY')
  await ordinaryPath(output, true)
  await mkdir(output, { recursive: false })
  const files = { 'controller-reuse-policy.json': finalBytes, 'UNSIGNED_FINALIZE_GRANT_PAYLOAD.json': Buffer.from(canonical(payload)),
    'actual-ed-public.json': publicBytes, 'actual-task.xml': xmlBytes, 'actual-task.sddl': sddlBytes,
    'independent-task-readback.json': independentBytes, 'revocation-migration.json': migrationBytes }
  const pins = []
  for (const [name, bytes] of Object.entries(files)) {
    await writeFile(path.join(output, name), bytes, { flag: 'wx' }); pins.push({ path: name, bytes: bytes.length, sha256: sha(bytes) })
  }
  await writeFile(path.join(output, 'FINALIZE_REVIEW_INDEX.json'), JSON.stringify({
    status: 'UNSIGNED_ACTUAL_INPUTS_NOT_AUTHORITY', planSha256, finalReusePolicySha256, signed: false,
    productionPolicyWritten: false, sourceXmlHashIsNotProofOfRegistration: true, files: pins }, null, 2) + '\n', { flag: 'wx' })
  return Object.freeze({ status: 'FINALIZE_REVIEW_INPUTS_PREPARED_NOT_SIGNED', output, planSha256, finalReusePolicySha256,
    signed: false, protectedReads: 0, protectedWrites: 0 })
}

export function parseBootstrapPreparationArguments(args) {
  const allowed = new Map([['--old-policy', 'oldPolicyPath'], ['--reuse-policy', 'reusePolicyPath'],
    ['--approval-input', 'approvalInputPath'], ['--output', 'output']]), options = {}
  assert.equal(args.length % 2, 0, 'BOOTSTRAP_PREPARE_ARGUMENTS_REJECTED')
  for (let index = 0; index < args.length; index += 2) {
    const name = allowed.get(args[index])
    assert.ok(name && !Object.hasOwn(options, name) && args[index + 1], 'BOOTSTRAP_PREPARE_ARGUMENTS_REJECTED')
    options[name] = args[index + 1]
  }
  assert.ok(options.oldPolicyPath || Object.keys(options).length === 0, 'BOOTSTRAP_PREPARE_POLICY_PATH_REQUIRED')
  return options
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2)
    if (args[0] === 'prepare-finalize') {
      const names = new Map([['--plan-root', 'planRoot'], ['--plan-sha256', 'planSha256'],
        ['--observation-input', 'observationInputPath'], ['--output', 'output']]), options = {}
      assert.equal((args.length - 1) % 2, 0, 'BOOTSTRAP_FINALIZE_ARGUMENTS_REJECTED')
      for (let index = 1; index < args.length; index += 2) {
        const name = names.get(args[index]); assert.ok(name && !Object.hasOwn(options, name) && args[index + 1], 'BOOTSTRAP_FINALIZE_ARGUMENTS_REJECTED')
        options[name] = args[index + 1]
      }
      assert.ok(options.planRoot && options.planSha256 && options.observationInputPath, 'BOOTSTRAP_FINALIZE_EXACT_INPUTS_REQUIRED')
      console.log(JSON.stringify(await prepareDockerJointBootstrapFinalize(options)))
    } else console.log(JSON.stringify(await prepareDockerJointBootstrap(parseBootstrapPreparationArguments(args))))
  }
  catch (error) {
    const reason = error instanceof Error ? error.message.split(/[\r\n]/)[0] : 'BOOTSTRAP_PREPARATION_FAILED'
    console.error(JSON.stringify({ status: 'BOOTSTRAP_PREPARATION_REJECTED', reason, protectedWrites: 0 })); process.exitCode = 1
  }
}
