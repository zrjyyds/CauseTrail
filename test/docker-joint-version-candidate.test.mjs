import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { candidateRoot } from '../scripts/prepare-docker-joint-version-candidate.mjs'
import { checkDockerJointBootstrapPins } from '../scripts/check-docker-joint-bootstrap-pins.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = filename => readFileSync(filename), json = filename => JSON.parse(read(filename))
const v = json(path.join(candidateRoot, 'VERSION_BINDINGS.json'))
const plan = json(path.join(v.planRoot, 'BOOTSTRAP_PLAN.json'))
const profile = await import(pathToFileURL(path.join(v.tools, 'fixed-grant-validation.mjs')).href)
const preparer = await import(pathToFileURL(path.join(v.tools, 'prepare-docker-joint-bootstrap.mjs')).href)
const oldRoot = path.resolve('../outputs/causetrail-install-fixed-pins-recovery-20261110/bootstrap-package-final')
const temporary = mkdtempSync(path.join(os.tmpdir(), 'causetrail-version-offline-'))

it('actual final Plan/Bootstrap/all raw files pass the existing fixed-pin gate', async () => {
  const result = await checkDockerJointBootstrapPins({ planRoot: v.planRoot, planSha256: v.planSha256 })
  assert.equal(result.status, 'PASS_OFFLINE_BOOTSTRAP_FIXED_PIN_CONSISTENCY')
  assert.equal(result.entrySha256, v.entrySha256)
  for (const [name, expected] of [['installation.json', v.installationDigest], ['installation-request.json', v.requestDigest],
    ['code/controller.mjs', v.controllerSha256], ['code/runtime/linux-worker.mjs', v.workerSha256]]) {
    assert.equal(hash(read(path.join(v.planRoot, 'stable-review-package', name))), expected)
  }
  assert.equal(profile.recovery.root, v.planRoot)
  assert.equal(profile.recovery.planSha256, v.planSha256)
})

it('new preparer accepts its actual reviewed inputs and rejects old or mixed triples', async () => {
  const oldPolicy = json(path.join(v.planRoot, 'inputs/old-maintenance-policy.raw.json'))
  const reuse = json(path.join(v.planRoot, 'inputs/reuse-policy-input.json'))
  const approval = json(path.join(v.planRoot, 'inputs/bootstrap-review-input.json'))
  preparer.inspectBootstrapReviewInputs(oldPolicy, reuse, approval)
  const legacy = await import('../scripts/prepare-docker-joint-bootstrap.mjs')
  assert.throws(() => legacy.inspectBootstrapReviewInputs(oldPolicy, reuse, approval))
  const oldReuse = json(path.join(oldRoot, 'inputs/reuse-policy-input.json'))
  assert.throws(() => preparer.inspectBootstrapReviewInputs(oldPolicy, oldReuse, approval))
  for (const key of ['installationDigest', 'requestDigest', 'packageRoot']) {
    const bad = structuredClone(reuse); bad.stableDeployment[key] = oldReuse.stableDeployment[key]
    assert.throws(() => preparer.inspectBootstrapReviewInputs(oldPolicy, bad, approval))
  }
  const result = await preparer.prepareDockerJointBootstrap({
    oldPolicyPath: path.join(v.planRoot, 'inputs/old-maintenance-policy.raw.json'),
    reusePolicyPath: path.join(v.planRoot, 'inputs/reuse-policy-input.json'),
    approvalInputPath: path.join(v.planRoot, 'inputs/bootstrap-review-input.json') })
  assert.equal(result.status, 'PREPARE_READ_ONLY_VALIDATED')
  assert.equal(result.protectedWrites, 0)
})

it('new Worker and Bridge agree; unsafe paths and cross-version Worker are refused', async () => {
  const proposal = json(path.join(candidateRoot, 'docker/DEPLOYMENT_PROPOSAL.json'))
  profile.assertFrozenWorkerPathCompatibility(proposal.proposedDeployment)
  const legacy = await import('../scripts/docker-joint-fixed-grant-validation.ts')
  assert.throws(() => legacy.assertFrozenWorkerPathCompatibility(proposal.proposedDeployment), /FROZEN_WORKER_PATH_REJECTED/)
  // The comprehensive Bridge safety negatives are in the reused signer suite.
  assert.equal(proposal.proposedDeployment.workerSha256, v.workerSha256)
  assert.equal(proposal.proposedDeployment.nodePath, v.linuxRoot + '/node')
  assert.equal(proposal.proposedDeployment.accessContract.daemonId, null)
  const files = plan.files.filter(p => p.path.startsWith('stable-review-package/code/validator-assets/'))
    .map(p => ({ path: p.path.slice('stable-review-package/code/validator-assets/'.length), bytes: p.bytes, sha256: p.sha256 }))
  assert.deepEqual(proposal.proposedDeployment.validatorAssets.files, files)
  assert.equal(hash(read(path.join(candidateRoot, 'docker/validator-assets.json'))), v.validatorAssetManifestDigest)
})

it('actual Consumer and Signer functions agree and reject cross-version inputs under WinPS51', () => {
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.resolve('test/docker-joint-version-candidate.test.ps1'), '-BindingsPath', path.join(candidateRoot, 'VERSION_BINDINGS.json'),
    '-FixtureRoot', temporary], { encoding: 'utf8', timeout: 120000 })
  writeFileSync(path.join(temporary, 'consumer-tests.stdout.raw'), result.stdout ?? '', { flag: 'wx' })
  writeFileSync(path.join(temporary, 'consumer-tests.stderr.raw'), result.stderr ?? '', { flag: 'wx' })
  assert.equal(result.status, 0, JSON.stringify({ stdout: result.stdout, stderr: result.stderr, error: result.error?.message }))
  const receipt = JSON.parse(result.stdout)
  assert.equal(receipt.status, 'PASS_OFFLINE'); assert.equal(receipt.productionKeyCalls, 0)
})

it('Operator and dedicated entries bind the final profile without changing security or historical claims', () => {
  const operator = read(path.join(v.tools, 'DEPLOYMENT_OPERATOR.ps1')).toString()
  for (const pin of [v.planRoot, v.planSha256, v.deploymentId, v.installationDigest, v.requestDigest, v.entrySha256]) assert.ok(operator.includes(pin))
  assert.ok(operator.includes(hash(read(path.join(v.tools, 'prepare-docker-joint-bootstrap.mjs')))))
  assert.ok(operator.includes('OPERATOR_GRANT_REVOKED') && operator.includes('OPERATOR_CONTROLLER_GRANT_ALREADY_CONSUMED'))
  const replacement = read(v.replacement).toString()
  for (const pin of [v.requestDigest + '.claim.json', 'a9accade86b64e2e66ad0f7d430c7e7008f406d5677ce09ff2a681669007c6c2.claim.json',
    '66f7152f-1581-458a-b542-0696e53915a2.bootstrap-install.claim.json', v.authorization.productionBaselineBootstrap]) assert.ok(replacement.includes(pin))
  assert.ok(replacement.includes('REPLACEMENT_UNTRUSTED_WRITER') && replacement.includes('REPLACEMENT_REPARSE_REJECTED'))
  assert.equal(v.authorization.inherited, false)
  assert.notEqual(v.requestDigest, json(path.join(oldRoot, 'BOOTSTRAP_PLAN.json')).frozen.requestDigest)
  for (const pin of v.templates) assert.equal(hash(read(pin.path)), pin.sha256, 'HISTORICAL_TEMPLATE_DRIFT:' + pin.path)
})

it('new Plan rejects the historical Bootstrap and every changed critical byte before authorization', async () => {
  await assert.rejects(checkDockerJointBootstrapPins({ planRoot: v.planRoot, planSha256: v.planSha256,
    bootstrapPath: path.join(oldRoot, 'bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1') }))
  await assert.rejects(checkDockerJointBootstrapPins({ planRoot: v.planRoot, planSha256: 'a'.repeat(64) }))
})
