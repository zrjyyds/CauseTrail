// Ordinary, read-only consistency gate. A PASS never grants production authority.
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { TextDecoder, isDeepStrictEqual } from 'node:util'
import { parseStrictJson } from './docker-joint-bootstrap-policy.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = /^[a-f0-9]{64}$/
const authority = 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1'
const control = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1'
const decoder = new TextDecoder('utf-8', { fatal: true })
const failure = (code, details) => Object.assign(new Error(code), { code, details })
const require = (value, code, details) => { if (!value) throw failure(code, details) }
const same = (actual, expected, name) => require(isDeepStrictEqual(actual, expected),
  'BOOTSTRAP_FIXED_PIN_MISMATCH', { field: name, actual, expected })

async function file(filename) {
  let cursor = filename
  while (cursor) {
    const current = await lstat(cursor)
    require(!current.isSymbolicLink(), 'BOOTSTRAP_FIXED_PIN_REPARSE_REJECTED', { path: cursor })
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  const before = await lstat(filename)
  require(before.isFile() && before.nlink === 1, 'BOOTSTRAP_FIXED_PIN_REGULAR_SINGLE_LINK_REQUIRED', { path: filename })
  const bytes = await readFile(filename), after = await lstat(filename)
  require(before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeMs === after.mtimeMs && bytes.length === before.size,
  'BOOTSTRAP_FIXED_PIN_INPUT_CHANGED', { path: filename })
  return bytes
}

function relativeFile(root, relative) {
  require(typeof relative === 'string' && relative.length > 0 && !relative.includes('\\')
    && !relative.split('/').some(part => !part || part === '.' || part === '..')
    && !path.isAbsolute(relative) && !relative.includes(':'), 'BOOTSTRAP_FIXED_PIN_PATH_REJECTED', { path: relative })
  const target = path.resolve(root, relative)
  require(target.startsWith(root + path.sep), 'BOOTSTRAP_FIXED_PIN_PATH_ESCAPE', { path: relative })
  return target
}

export function inspectBootstrapFixedProfile(source, expected) {
  const assignments = [...source.matchAll(/^\$script:BootstrapFixedPinsJson\s*=\s*'((?:[^']|'')*)'\s*\r?$/gm)]
  if (assignments.length !== 1) {
    // Diagnose the real legacy source rather than inventing a fixed copy of it.
    const legacyNames = { sourcePolicySha256: 'sourcePolicySha256', oldModuleSha256: 'oldModuleSha256',
      newModuleSha256: 'newModuleSha256', 'frozen.installationDigest': 'installationDigest', 'runtime.nodeSha256': 'nodeSha256' }
    const mismatches = []
    for (const [expression, name] of Object.entries(legacyNames)) {
      const escaped = expression.replaceAll('.', '\\.')
      const values = [...source.matchAll(new RegExp('\\$plan\\.' + escaped + "\\s+-ceq\\s+'([a-f0-9]{64})'", 'g'))]
      for (const value of values) if (value[1] !== expected[name]) mismatches.push({ field: name, embedded: value[1], final: expected[name] })
    }
    if (mismatches.length) throw failure('BOOTSTRAP_FIXED_MIGRATION_PINS_REQUIRED', { legacy: true, mismatches })
    throw failure('BOOTSTRAP_RENDERED_FIXED_PROFILE_REQUIRED', { assignmentCount: assignments.length })
  }
  const literal = assignments[0][1].replaceAll("''", "'")
  require(literal !== '__CAUSETRAIL_FIXED_PINS_JSON__', 'BOOTSTRAP_RENDERED_FIXED_PROFILE_REQUIRED')
  const profile = parseStrictJson(Buffer.from(literal, 'utf8'))
  same(Object.keys(profile).sort(), Object.keys(expected).sort(), 'fixedProfile.keys')
  for (const name of Object.keys(expected)) same(profile[name], expected[name], 'fixedProfile.' + name)
  // Reintroducing legacy pin predicates beside a correct profile is rejected too.
  const remaining = source.replace(assignments[0][0], '')
  for (const match of remaining.matchAll(/\$plan\.[A-Za-z.]+\s+-ceq\s+'([a-f0-9]{64})'/g)) {
    throw failure('BOOTSTRAP_LEGACY_INLINE_PIN_REJECTED', { embedded: match[1] })
  }
  return profile
}

export async function checkDockerJointBootstrapPins({ planRoot, planSha256, bootstrapPath } = {}) {
  require(typeof planRoot === 'string' && path.isAbsolute(planRoot) && path.resolve(planRoot) === planRoot,
    'BOOTSTRAP_FIXED_PIN_ABSOLUTE_ROOT_REQUIRED')
  require(!/^C:\\(?:Program Files|ProgramData)(?:\\|$)/i.test(planRoot), 'BOOTSTRAP_FIXED_PIN_PROTECTED_ROOT_FORBIDDEN')
  if (planSha256 !== undefined) require(digest.test(planSha256), 'BOOTSTRAP_FIXED_PIN_PLAN_SHA_REQUIRED')
  const planBytes = await file(path.join(planRoot, 'BOOTSTRAP_PLAN.json'))
  const actualPlanSha256 = hash(planBytes)
  if (planSha256 !== undefined) same(actualPlanSha256, planSha256, 'planSha256')
  const plan = parseStrictJson(planBytes)
  same(plan.schema, 'causetrail.docker-joint.bootstrap-plan.v1', 'plan.schema')
  same(plan.status, 'PREPARED_NO_AUTHORITY', 'plan.status')
  same(plan.packageRoot, planRoot, 'plan.packageRoot')
  same(plan.stablePackageRoot, path.join(planRoot, 'stable-review-package'), 'plan.stablePackageRoot')
  require(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(plan.deploymentId),
    'BOOTSTRAP_FIXED_PIN_DEPLOYMENT_REQUIRED')
  require(Array.isArray(plan.files) && plan.files.length > 0, 'BOOTSTRAP_FIXED_PIN_FILES_REQUIRED')
  const data = new Map(), pins = new Map()
  for (const pin of plan.files) {
    const key = pin.path.toLowerCase()
    require(!pins.has(key) && digest.test(pin.sha256) && Number.isSafeInteger(pin.bytes) && pin.bytes > 0,
      'BOOTSTRAP_FIXED_PIN_INVENTORY_REJECTED', { path: pin.path })
    const bytes = await file(relativeFile(planRoot, pin.path))
    same(bytes.length, pin.bytes, pin.path + '.bytes')
    same(hash(bytes), pin.sha256, pin.path + '.sha256')
    pins.set(key, pin); data.set(pin.path, bytes)
  }
  const bytes = name => { require(data.has(name), 'BOOTSTRAP_FIXED_PIN_REQUIRED_FILE_MISSING', { path: name }); return data.get(name) }
  const sha = name => hash(bytes(name))
  const json = name => parseStrictJson(bytes(name))
  const installation = json('stable-review-package/installation.json')
  const request = json('stable-review-package/installation-request.json')
  const manifest = json('authority/docker-joint-task-deployment.json')
  const oldPolicy = json('inputs/old-maintenance-policy.raw.json')
  const reviewInput = json('inputs/bootstrap-review-input.json')
  const reuseInput = json('inputs/reuse-policy-input.json')
  same(plan.frozen.installationDigest, sha('stable-review-package/installation.json'), 'installationDigest.finalRawBytes')
  same(plan.frozen.requestDigest, sha('stable-review-package/installation-request.json'), 'requestDigest.finalRawBytes')
  same(installation.protocol, 'causetrail-controller-installation-v1', 'installation.protocol')
  same(request.protocol, 'causetrail-controller-stable-install-request-v1', 'request.protocol')
  same(request.installationDigest, plan.frozen.installationDigest, 'request.installationDigest')
  same(installation.versionId, plan.frozen.versionId, 'installation.versionId')
  same(request.versionId, plan.frozen.versionId, 'request.versionId')
  same(installation.root, plan.stableTarget, 'installation.root')
  same(request.target, plan.stableTarget, 'request.target')
  same(plan.stableTarget, path.win32.join('C:\\Program Files\\MiniCodeJointController\\versions', 'controller-' + plan.frozen.versionId), 'stableTarget.version')
  same(installation.controllerEntry, 'controller.mjs', 'installation.controllerEntry')
  same(request.controllerEntry, installation.controllerEntry, 'request.controllerEntry')
  for (const pin of installation.files) {
    const name = 'stable-review-package/code/' + pin.path
    same(sha(name), pin.sha256, 'installation.files.' + pin.path + '.sha256')
    same(bytes(name).length, pin.bytes, 'installation.files.' + pin.path + '.bytes')
  }
  same(plan.entry.source, 'bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1', 'entry.source')
  same(plan.entry.target, path.win32.join(authority, 'Invoke-DockerJointAdmissionBootstrap.ps1'), 'entry.target')
  same(plan.entrySha256, sha(plan.entry.source), 'entrySha256.finalRawBytes')
  same(plan.entry.sha256, plan.entrySha256, 'entry.sha256')
  const sourceBytes = bootstrapPath ? await file(bootstrapPath) : bytes(plan.entry.source)
  same(hash(sourceBytes), plan.entrySha256, 'bootstrapSource.sha256')
  const source = decoder.decode(sourceBytes)
  if (/^\$script:BootstrapFixedPinsJson\s*=/m.test(source)) {
    same(plan.frozen.reviewIndexSha256, sha('inputs/frozen-review-index.json'), 'reviewIndexSha256.actualReviewedRawBytes')
    same(plan.oldModuleSha256, sha('inputs/old-maintenance-module.raw.psm1'), 'oldModuleSha256.actualFrozenRawBytes')
  }
  same(plan.sourcePolicySha256, sha('inputs/old-maintenance-policy.raw.json'), 'sourcePolicySha256')
  same(oldPolicy.codeHashes['CauseTrail.Maintenance.psm1'], plan.oldModuleSha256, 'oldModuleSha256')
  same(oldPolicy.codeHashes['invoke-causetrail-maintenance.ps1'], plan.wrapperSha256, 'oldWrapperSha256')
  same(plan.newModuleSha256, sha('authority/CauseTrail.Maintenance.psm1'), 'newModuleSha256')
  same(plan.wrapperSha256, sha('authority/invoke-causetrail-maintenance.ps1'), 'wrapperSha256')
  same(plan.runtime.nodeSha256, sha('authority/docker-joint-bootstrap-node.exe'), 'runtime.nodeSha256')
  same(plan.runtime.nodeSha256, sha('stable-review-package/code/node.exe'), 'installation.nodeSha256')
  same(plan.runtime.helperSha256, sha('authority/docker-joint-custody-init.mjs'), 'runtime.helperSha256')
  same(plan.custody.initializerSha256, sha('authority/Initialize-CauseTrailDockerJointEdCustody.ps1'), 'custody.initializerSha256')
  same(plan.independentReadback.scriptSha256, sha('authority/Read-DockerJointBootstrap.ps1'), 'independentReadback.scriptSha256')
  same(plan.taskManifest.source, 'authority/docker-joint-task-deployment.json', 'taskManifest.source')
  same(plan.taskManifest.sha256, sha(plan.taskManifest.source), 'taskManifest.sha256')
  same(plan.taskManifest.sourceXmlSha256, sha('authority/DockerJointAdmission.xml'), 'taskManifest.sourceXmlSha256')
  same(manifest.xmlSha256, plan.taskManifest.sourceXmlSha256, 'manifest.xmlSha256')
  same(manifest.sddl, plan.taskManifest.requiredSddl, 'manifest.sddl')
  same(manifest.actionSha256, sha('authority/Invoke-CauseTrailDockerJointAdmission.ps1'), 'manifest.actionSha256')
  same(plan.dockerAdmissionBase.actionSha256, manifest.actionSha256, 'admission.actionSha256')
  same(plan.dockerAdmissionBase.delegation.issuerScriptSha256, sha('authority/docker-joint-delegated-issuer.mjs'), 'issuerScriptSha256')
  same(plan.dockerAdmissionBase.delegation.issuerNodeSha256, plan.runtime.nodeSha256, 'issuerNodeSha256')
  same(plan.dockerAdmissionBase.delegation.issuerNodePath, path.win32.join(plan.stableTarget, 'node.exe'), 'issuerNodePath')
  same(plan.ed.keyId, reviewInput.edKeyId, 'ed.keyId.explicitReviewInput')
  same(plan.ed.privatePath, path.win32.join(control, 'keys/docker-joint-delegated-ed25519.pem'), 'ed.privatePath')
  same(plan.dockerAdmissionBase.delegation.privateKeyPath, plan.ed.privatePath, 'delegation.privateKeyPath')
  same(plan.dockerAdmissionBase.delegation.selfTestEnabled, reviewInput.selfTestEnabled, 'delegation.selfTestEnabled')
  same(plan.codingLimits, reviewInput.codingLimits, 'codingLimits.explicitReviewInput')
  same(plan.dockerAdmissionBase.limits, plan.codingLimits, 'admission.limits')
  same(reuseInput.stableDeployment.installationDigest, plan.frozen.installationDigest, 'reuseInput.installationDigest')
  same(reuseInput.stableDeployment.requestDigest, plan.frozen.requestDigest, 'reuseInput.requestDigest')
  for (const stage of Object.values(plan.policyStages)) same(stage.sha256, sha(stage.path), 'policyStages.' + stage.path)
  const transition = json(plan.policyStages.transitionReuse.path)
  same(transition.stableDeployment.packageRoot, plan.stablePackageRoot, 'transition.stableDeployment.packageRoot')
  same(transition.stableDeployment.installationDigest, plan.frozen.installationDigest, 'transition.stableDeployment.installationDigest')
  same(transition.stableDeployment.requestDigest, plan.frozen.requestDigest, 'transition.stableDeployment.requestDigest')
  for (const pin of plan.protectedFiles) {
    same(pin.sha256, sha(pin.source), 'protectedFiles.' + pin.source + '.sha256')
    same(pin.bytes, bytes(pin.source).length, 'protectedFiles.' + pin.source + '.bytes')
    same(pin.target, path.win32.join(authority, path.win32.basename(pin.source)), 'protectedFiles.' + pin.source + '.target')
  }
  const expected = { schema: 'causetrail.docker-joint.bootstrap-fixed-pins.v1', packageRoot: planRoot,
    deploymentId: plan.deploymentId, versionId: plan.frozen.versionId, installationDigest: plan.frozen.installationDigest,
    requestDigest: plan.frozen.requestDigest, reviewIndexSha256: plan.frozen.reviewIndexSha256,
    sourcePolicySha256: plan.sourcePolicySha256, oldModuleSha256: plan.oldModuleSha256, newModuleSha256: plan.newModuleSha256,
    wrapperSha256: plan.wrapperSha256, nodeSha256: plan.runtime.nodeSha256, controllerSha256: sha('stable-review-package/code/controller.mjs'),
    issuerSha256: plan.dockerAdmissionBase.delegation.issuerScriptSha256, actionSha256: manifest.actionSha256,
    taskManifestSha256: plan.taskManifest.sha256, sourceTaskXmlSha256: plan.taskManifest.sourceXmlSha256,
    taskSddl: plan.taskManifest.requiredSddl, initializerSha256: plan.custody.initializerSha256,
    readbackScriptSha256: plan.independentReadback.scriptSha256, helperSha256: plan.runtime.helperSha256, edKeyId: plan.ed.keyId }
  inspectBootstrapFixedProfile(source, expected)
  // Check files again so concurrent ordinary edits cannot yield a false stable snapshot.
  for (const pin of plan.files) same(hash(await file(relativeFile(planRoot, pin.path))), pin.sha256, pin.path + '.finalSha256')
  same(hash(await file(path.join(planRoot, 'BOOTSTRAP_PLAN.json'))), actualPlanSha256, 'plan.finalSha256')
  return Object.freeze({ status: 'PASS_OFFLINE_BOOTSTRAP_FIXED_PIN_CONSISTENCY', planRoot, planSha256: actualPlanSha256,
    entrySha256: plan.entrySha256, deploymentId: plan.deploymentId, versionId: plan.frozen.versionId,
    installationDigest: plan.frozen.installationDigest, requestDigest: plan.frozen.requestDigest,
    checkedFileCount: plan.files.length, fixedProfileFieldCount: Object.keys(expected).length,
    source: 'FINAL_ON_DISK_BYTES_NOT_A_SUBSTITUTED_FIXTURE', productionApproval: false, protectedReads: 0, writes: 0, authority: 'NONE' })
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2), options = {}
    const names = new Map([['--plan-root', 'planRoot'], ['--plan-sha256', 'planSha256']])
    require(args.length === 4, 'BOOTSTRAP_FIXED_PIN_EXACT_CLI_ARGUMENTS_REQUIRED')
    for (let i = 0; i < args.length; i += 2) {
      const name = names.get(args[i])
      require(name && !Object.hasOwn(options, name) && args[i + 1], 'BOOTSTRAP_FIXED_PIN_EXACT_CLI_ARGUMENTS_REQUIRED')
      options[name] = args[i + 1]
    }
    require(options.planRoot && options.planSha256, 'BOOTSTRAP_FIXED_PIN_EXACT_CLI_ARGUMENTS_REQUIRED')
    console.log(JSON.stringify(await checkDockerJointBootstrapPins(options), null, 2))
  } catch (error) {
    console.error(JSON.stringify({ status: 'REJECT_OFFLINE_BOOTSTRAP_FIXED_PIN_CONSISTENCY', code: error.code ?? error.message,
      details: error.details ?? null, productionApproval: false, authority: 'NONE' }, null, 2))
    process.exitCode = 1
  }
}
