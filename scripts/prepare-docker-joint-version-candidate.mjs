// One fixed asset migration. This builds ordinary review inputs, never authority.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { checkDockerJointBootstrapPins } from './check-docker-joint-bootstrap-pins.mjs'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputs = path.resolve(source, '../outputs')
const oldReview = path.join(outputs, 'causetrail-validator-first-error-fix-20261109')
const runtime = path.join(outputs, 'causetrail-worker-path-contract-20261111')
const oldPlan = path.join(outputs, 'causetrail-install-fixed-pins-recovery-20261110/bootstrap-package-final')
const replacementRoot = path.join(outputs, 'causetrail-bootstrap-entry-replacement-20261110')
const activationRoot = path.join(outputs, 'causetrail-bootstrap-consumer-activation-20261110')
export const candidateRoot = path.join(outputs, 'causetrail-docker-version-binding-20261111/candidate-final')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
    : '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
const old = {
  version: 'docker-v1-admission-dea3ba514524576e', deployment: '66f7152f-1581-458a-b542-0696e53915a2',
  plan: 'dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739',
  entry: '3fca0fc54700627e8759dea1a88de0d5c58686336f9ead08acf6ca180f915140',
  installation: 'd211d457dc6a50d3db5ffa812c956d0e37d0b54a2f6730e549463922c3cbf54b',
  request: 'a9accade86b64e2e66ad0f7d430c7e7008f406d5677ce09ff2a681669007c6c2',
  review: '69c6bbcc93aceb575df841c7d298b1c27fc6c01b249fe864b7535a6a424d5b67',
  worker: 'a0efd898ed8b5a5993a1510960b83e1de608380643a75932919eeaea20233c84',
}
const next = {
  version: 'docker-v1-admission-6efabdd99a22c481',
  installation: '778df8a029da0c817165fa017a880865b3670a17f0fba96a8dcf6eb19e71cdb9',
  request: '82d59e2255f8792553f698ddb98be1abefe08228f302b7e965f76c56e5ced04b',
  worker: 'd18b6b5e270e5bcf77846b65fe84e4460f9e1d974d7db7b55a35590b7af50a32',
  controller: '133b91e18389b2c4a82225d0ba614586841b6e02db9056c17b5617a6adad5da1',
}
const templates = new Map(), changes = []
async function bytes(filename, expected) {
  let cursor = filename
  while (cursor) {
    assert.ok(!(await lstat(cursor)).isSymbolicLink(), 'VERSION_INPUT_REPARSE')
    const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent
  }
  const before = await lstat(filename)
  assert.ok(before.isFile() && before.nlink === 1, 'VERSION_INPUT_REGULAR_SINGLE_LINK')
  const data = await readFile(filename), after = await lstat(filename)
  assert.ok(before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs, 'VERSION_INPUT_CHANGED')
  if (expected) assert.equal(hash(data), expected, 'VERSION_INPUT_SHA:' + filename)
  templates.set(filename, hash(data))
  return data
}
async function put(filename, data) {
  assert.ok(filename.startsWith(candidateRoot + path.sep), 'VERSION_OUTPUT_SCOPE')
  await mkdir(path.dirname(filename), { recursive: true })
  await writeFile(filename, data, { flag: 'wx' })
  return hash(data)
}
async function json(filename, value) { return put(filename, canonical(value)) }
function replace(text, from, to, required = true) {
  const count = text.split(from).length - 1
  assert.ok(count || !required, 'VERSION_TEMPLATE_ANCHOR_MISSING:' + from)
  if (count) changes.push({ from, to, count })
  return text.replaceAll(from, to)
}
function scope(text, plan, planSha, reviewSha) {
  for (const [from, to] of [[oldPlan, plan.packageRoot], [old.plan, planSha], [old.deployment, plan.deploymentId],
    [old.version, next.version], [old.installation, next.installation], [old.request, next.request],
    [old.entry, plan.entrySha256], [old.review, reviewSha], [old.worker, next.worker]]) {
    text = replace(text, from, to, false)
    text = replace(text, from.replaceAll('\\', '\\\\'), to.replaceAll('\\', '\\\\'), false)
  }
  return text
}
async function render(from, to, transform, expected) {
  const original = await bytes(from, expected), result = transform(original.toString('utf8'))
  return put(to, result)
}

export async function prepareVersionCandidate() {
  // A partial failed output is evidence too: never overwrite or retry it.
  await mkdir(path.dirname(candidateRoot), { recursive: true })
  await mkdir(candidateRoot)
  const tools = path.join(candidateRoot, 'tools'), reviewRoot = path.join(candidateRoot, 'review-inputs')
  const planRoot = path.join(candidateRoot, 'bootstrap-package')
  const originalReview = JSON.parse((await bytes(path.join(oldReview, 'FINAL_REVIEW_INDEX.json'), old.review)).toString())
  const reviewFiles = []
  for (const pin of originalReview.files) {
    assert.ok(!pin.path.split(/[\\/]/).includes('..') && !path.isAbsolute(pin.path))
    const previous = await bytes(path.join(oldReview, pin.path), pin.sha256)
    assert.equal(previous.length, pin.bytes)
    const data = pin.path.startsWith('stable-review-package/') ? await bytes(path.join(runtime, pin.path)) : previous
    await put(path.join(reviewRoot, pin.path), data)
    reviewFiles.push({ path: pin.path, bytes: data.length, sha256: hash(data) })
  }
  for (const [relative, expected] of [['installation.json', next.installation], ['installation-request.json', next.request],
    ['code/runtime/linux-worker.mjs', next.worker], ['code/controller.mjs', next.controller]]) {
    await bytes(path.join(reviewRoot, 'stable-review-package', relative), expected)
  }
  const reviewSha = await json(path.join(reviewRoot, 'FINAL_REVIEW_INDEX.json'), { ...originalReview,
    status: 'CANDIDATE_REVIEW_INPUTS_ONLY_NOT_APPROVED', oldStaticApprovalInherited: false, files: reviewFiles })
  const preparer = path.join(tools, 'prepare-docker-joint-bootstrap.mjs')
  const preparerSha = await render(path.join(source, 'scripts/prepare-docker-joint-bootstrap.mjs'), preparer, text => {
    text = replace(text, "const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')", 'const sourceRoot = ' + JSON.stringify(source))
    text = replace(text, "const frozenRoot = path.join(outputsRoot, 'causetrail-validator-first-error-fix-20261109')", 'const frozenRoot = ' + JSON.stringify(reviewRoot))
    for (const k of ['version', 'installation', 'request']) text = replace(text, old[k], next[k])
    return replace(text, old.review, reviewSha)
  }, '241d1870a8e2db7132bda499700f2e72ead0c56ce99d3418db99cd0078a8fcc9')
  for (const name of ['docker-joint-bootstrap-policy.mjs', 'check-docker-joint-bootstrap-pins.mjs']) {
    await put(path.join(tools, name), await bytes(path.join(source, 'scripts', name)))
  }
  const oldPolicyPath = path.join(oldPlan, 'inputs/old-maintenance-policy.raw.json')
  const reuse = JSON.parse((await bytes(path.join(oldPlan, 'inputs/reuse-policy-input.json'))).toString())
  reuse.stableDeployment = { packageRoot: path.join(reviewRoot, 'stable-review-package'),
    installationDigest: next.installation, requestDigest: next.request }
  const reusePath = path.join(candidateRoot, 'inputs/reuse-policy-input.json')
  await json(reusePath, reuse)
  const approvalInputPath = path.join(oldPlan, 'inputs/bootstrap-review-input.json')
  const generator = await import(pathToFileURL(preparer).href)
  const result = await generator.prepareDockerJointBootstrap({ oldPolicyPath, reusePolicyPath: reusePath, approvalInputPath, output: planRoot })
  const plan = JSON.parse((await bytes(path.join(planRoot, 'BOOTSTRAP_PLAN.json'), result.planSha256)).toString())
  const migrate = text => scope(text, plan, result.planSha256, reviewSha)
  const replacementSource = path.join(replacementRoot, 'replacement-consumer/Invoke-CauseTrailBootstrapEntryReplacement.ps1')
  const replacement = path.join(candidateRoot, 'consumers/Invoke-CauseTrailBootstrapEntryReplacement.ps1')
  const replacementSha = await render(replacementSource, replacement, text => replace(migrate(text),
    "@('3a735218-eeb0-41e0-adde-1693c9ec8431.bootstrap-install.claim.json',",
    // Keep the historical baseline guards as well as the new deployment guards.
    "@('" + old.request + ".claim.json','" + old.deployment + ".bootstrap-install.claim.json','3a735218-eeb0-41e0-adde-1693c9ec8431.bootstrap-install.claim.json',"),
  '56bcb62a2c261f8d374fcc0f9d7ca62000c5b7f3facc5f0afdf1fe53c78f6f3b')
  const activationSource = path.join(activationRoot, 'activation-entry/Invoke-CauseTrailBootstrapReplacementConsumerActivation.ps1')
  const activation = path.join(candidateRoot, 'consumers/Invoke-CauseTrailBootstrapReplacementConsumerActivation.ps1')
  const activationTransform = text => replace(replace(replace(migrate(text), replacementSource, replacement),
    '56bcb62a2c261f8d374fcc0f9d7ca62000c5b7f3facc5f0afdf1fe53c78f6f3b', replacementSha), activationSource, activation)
  const activationSha = await render(activationSource, activation, activationTransform,
    '48c74e1f6543cd54db8c550bc4412db70d8c8b03aebfda8fd640082f0badb3cc')
  const replacementSignerTemplate = path.join(replacementRoot, 'recovery-handoff-final-authorizable-complete-v2/BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1')
  const replacementSigner = path.join(tools, 'BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1')
  await render(replacementSignerTemplate, replacementSigner, text => replace(replace(migrate(text),
    '56bcb62a2c261f8d374fcc0f9d7ca62000c5b7f3facc5f0afdf1fe53c78f6f3b', replacementSha),
  path.join(source, 'scripts/Invoke-CauseTrailBootstrapEntryReplacement.ps1'), replacement),
  '6e10a133a3ec5ae0a24bb32e809b1a1f4d8bec90279163c271d1f43372e751db')
  await render(path.join(activationRoot, 'activation-package-final/BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1'),
    path.join(tools, 'BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1'), text => replace(activationTransform(text),
      '48c74e1f6543cd54db8c550bc4412db70d8c8b03aebfda8fd640082f0badb3cc', activationSha),
    '993758dd4065e44c58a596688e7706a47dc6b9ba11e9a700bf447d147be72c5d')
  const signerText = (await bytes(replacementSigner)).toString()
  const gate = signerText.slice(signerText.indexOf('function Invoke-RecoveryFixedPinGate {'), signerText.indexOf('function Require-Replacement'))
  assert.ok(gate.startsWith('function Invoke-RecoveryFixedPinGate {') && gate.endsWith('\n'))
  const installSha = await render(path.join(source, 'scripts/Invoke-DockerJointInstallGrantSigning.ps1'),
    path.join(tools, 'Invoke-DockerJointInstallGrantSigning.ps1'), text => {
      text = migrate(text)
      for (const [a, b] of [[path.join(oldReview, 'bootstrap-package'), planRoot],
        ['3a735218-eeb0-41e0-adde-1693c9ec8431', plan.deploymentId],
        ['b235148df4b123d30676cb5ff26c553bdcf62ccabebf2f5164259ae8164bfa7a', result.planSha256],
        ['833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb', plan.entrySha256],
        ["(Join-Path (Split-Path -Parent $pins.planRoot) 'FINAL_REVIEW_INDEX.json')", "(Join-Path $pins.planRoot 'inputs\\frozen-review-index.json')"]]) text = replace(text, a, b)
      return replace(text, 'function Read-FixedSigningInputs($Locks){', gate + 'function Read-FixedSigningInputs($Locks){\n    Invoke-RecoveryFixedPinGate')
    }, 'a95f6ae3e8fc750f69a3d9167b314f14dd78663cca7019e157ab4eaaf0e376a8')
  await render(path.join(replacementRoot, 'recovery-handoff-final-authorizable-complete-v2/DEPLOYMENT_RECOVERY_OPERATOR_COMMANDS.ps1'),
    path.join(tools, 'DEPLOYMENT_OPERATOR.ps1'), text => {
      text = replace(migrate(text), path.join(source, 'scripts/prepare-docker-joint-bootstrap.mjs'), preparer)
      text = replace(text, '241d1870a8e2db7132bda499700f2e72ead0c56ce99d3418db99cd0078a8fcc9', preparerSha)
      // The previous reviewer decision remains provenance only. New scope needs new RSA approvals.
      return replace(text, "    Assert-Hash $review 'cf1e5f6872b3b57e544e6867cb64ad1b2e3838a71cfc97041dc90e934848de76'",
        "    # Historical unchanged Authority provenance; not approval of this new deployment.\n    Assert-Hash $review 'cf1e5f6872b3b57e544e6867cb64ad1b2e3838a71cfc97041dc90e934848de76'\n    Assert-Hash (Join-Path $PlanRoot 'inputs\\frozen-review-index.json') '" + reviewSha + "'")
    })

  let validatorSource = migrate((await bytes(path.join(source, 'scripts/docker-joint-fixed-grant-validation.ts'),
    'c96ca27f4131e45c91d54df08c81e8ace68c536d4fee943d7fe97987c9cc8ed2')).toString())
  const linuxRoot = '/home/zrj/causetrail/docker-joint-6efabdd99a22c481'
  validatorSource = replace(validatorSource, '/home/zrj/causetrail/docker-joint-dea3ba514524576e', linuxRoot)
  await put(path.join(tools, 'docker-joint-fixed-grant-validation.ts'), validatorSource)
  const bundled = await build({ stdin: { contents: validatorSource, resolveDir: path.join(source, 'scripts'), loader: 'ts' },
    bundle: true, platform: 'node', format: 'esm', write: false, plugins: [{ name: 'fixed-public-helpers', setup(b) {
      b.onResolve({ filter: /^\.\/((prepare-docker-joint-bootstrap)|(docker-joint-bootstrap-policy)|(check-docker-joint-bootstrap-pins))\.mjs$/ },
        args => ({ path: pathToFileURL(path.join(tools, args.path)).href, external: true }))
    } }] })
  const validator = path.join(tools, 'fixed-grant-validation.mjs'), validatorSha = await put(validator, bundled.outputFiles[0].contents)
  const supportSha = await render(path.join(source, 'scripts/DockerJoint.FixedPurposeSigning.ps1'), path.join(tools, 'DockerJoint.FixedPurposeSigning.ps1'), text => {
    text = replace(migrate(text), path.join(source, 'scripts'), tools)
    for (const [a, b] of [[path.join(outputs, 'causetrail-fixed-purpose-signing-20261111/fixed-grant-validation-final.mjs'), validator],
      ['1b2f4412150b68662c6ff06b149f3d608e4f5bd1b09a7a4e9fdf6faddcf0530c', validatorSha],
      ['a95f6ae3e8fc750f69a3d9167b314f14dd78663cca7019e157ab4eaaf0e376a8', installSha],
      ['241d1870a8e2db7132bda499700f2e72ead0c56ce99d3418db99cd0078a8fcc9', preparerSha],
      ['d7880db9b7ecb270ac3277afaf9a036ed6c91694b340bb2b82c5953f1bdcd10e', plan.policyStages.transitionReuse.sha256]]) text = replace(text, a, b)
    return text
  }, '4d8e7e632b2f35678980bbf4c08f71a5536fcf11398c06c29243268e4f2cae7c')
  for (const name of ['Finalize', 'SelfTestTask', 'CodingTask']) {
    const file = 'Invoke-DockerJoint' + name + 'GrantSigning.ps1'
    await render(path.join(source, 'scripts', file), path.join(tools, file), text => replace(replace(text,
      path.join(source, 'scripts/DockerJoint.FixedPurposeSigning.ps1'), path.join(tools, 'DockerJoint.FixedPurposeSigning.ps1')),
    '4d8e7e632b2f35678980bbf4c08f71a5536fcf11398c06c29243268e4f2cae7c', supportSha))
  }
  const assets = plan.files.filter(p => p.path.startsWith('stable-review-package/code/validator-assets/'))
    .map(p => ({ path: p.path.slice('stable-review-package/code/validator-assets/'.length), bytes: p.bytes, sha256: p.sha256 }))
  const manifest = { protocol: 'causetrail-validator-readonly-assets-v1', installationDigest: next.installation, directory: 'validator-assets', files: assets }
  await json(path.join(candidateRoot, 'docker/validator-assets.json'), manifest)
  const proposal = JSON.parse((await bytes(path.join(outputs, 'causetrail-e2e-parallel-20261111/DOCKER_PERMISSION_AND_RUNTIME_REQUEST.json'))).toString())
  // Retain unknown daemon fields. A proposal is never runtime evidence or permission.
  const migratedProposal = JSON.parse(migrate(JSON.stringify(proposal)).replaceAll('/home/zrj/causetrail/docker-joint-dea3ba514524576e', linuxRoot))
  migratedProposal.preparedAtUtc = new Date().toISOString()
  migratedProposal.runtimeDeploymentScope.precondition = 'New version target absence NOT_VERIFIED. Immediately before separately authorized CreateNew deployment verify absence, realpaths, owner/mode, nlink and raw source digests; existing or unknown state stops without overwrite.'
  migratedProposal.proposedDeployment.validatorAssets.files = assets
  migratedProposal.proposedDeployment.validatorAssets.manifestDigest = hash(canonical(manifest))
  await json(path.join(candidateRoot, 'docker/DEPLOYMENT_PROPOSAL.json'), migratedProposal)
  const fixedPinCheck = await checkDockerJointBootstrapPins({ planRoot, planSha256: result.planSha256 })
  for (const [filename, expected] of templates) assert.equal(hash(await readFile(filename)), expected, 'VERSION_TEMPLATE_MODIFIED')
  const binding = { schema: 'causetrail.docker-joint.version-candidate.v1', status: 'CANDIDATE_STATIC_BINDINGS_NOT_AUTHORITY',
    versionId: next.version, deploymentId: plan.deploymentId, planRoot, planSha256: result.planSha256,
    entrySha256: plan.entrySha256, installationDigest: next.installation, requestDigest: next.request,
    controllerSha256: next.controller, workerSha256: next.worker, reviewIndexSha256: reviewSha,
    replacement, replacementSha256: replacementSha, activation, activationSha256: activationSha,
    tools, linuxRoot, validatorAssetManifestDigest: hash(canonical(manifest)), fixedPinCheck,
    authorization: { inherited: false, signed: false, protectedWrites: 0, claimsConsumed: 0, dockerOperations: 0, paidRequests: 0,
      productionBaselineBootstrap: '833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb',
      oldGrantScope: 'OLD_VERSION_ONLY_NOT_REUSABLE', newControllerGrantPublication: next.request + '.json',
      previousReviewerDecision: 'HISTORICAL_PROVENANCE_ONLY_NEW_VERSION_REQUIRES_OWN_APPROVAL',
      stop: 'STOP_BEFORE_PRODUCTION_REVIEW_SIGNING_ACTIVATION_AND_DEPLOYMENT' },
    templates: [...templates].map(([filename, sha256]) => ({ path: filename, sha256 })), changes }
  await json(path.join(candidateRoot, 'VERSION_BINDINGS.json'), binding)
  return binding
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  assert.equal(process.argv.length, 2, 'FIXED_VERSION_NO_OVERRIDES')
  const result = await prepareVersionCandidate()
  process.stdout.write(JSON.stringify({ status: result.status, planRoot: result.planRoot, planSha256: result.planSha256, deploymentId: result.deploymentId }) + '\n')
}
