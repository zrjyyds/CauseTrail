import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ACTIVATION_SIGNING_PINS, renderActivationSigner, renderActivationCommands } from '../scripts/prepare-bootstrap-replacement-consumer-activation.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const retained = await readFile(ACTIVATION_SIGNING_PINS.retainedSigner, 'utf8')
const entry = await readFile(ACTIVATION_SIGNING_PINS.entrySource, 'utf8')
const signer = renderActivationSigner(retained, entry)
const entryHash = createHash('sha256').update(entry).digest('hex')

test('activation adapter keeps approved retained signing mechanics and binds actual new entry bytes', () => {
  for (const fragment of ['Microsoft Software Key Storage Provider', 'CngExportPolicies]::None', '[IO.FileMode]::CreateNew', '$stream.Flush($true)',
    "[ValidateSet('PREPARE','SIGN')][string]$Mode='PREPARE'", `activationEntrySha256='${entryHash}'`, 'SIGN_FIXED_CONSUMER_ACTIVATION_ONLY',
    'INSTALL_GRANT_EXPLICIT_APPROVED_BINDINGS_REQUIRED', 'Invoke-RecoveryFixedPinGate']) assert.ok(signer.includes(fragment), fragment)
  assert.throws(() => renderActivationSigner(retained + '# drift', entry), /ACTIVATION_RETAINED_SIGNER_HASH_REQUIRED/)
})

test('activation has one fixed purpose and new publication path independent of expired Controller Grant', () => {
  for (const fragment of ['CAUSETRAIL_BOOTSTRAP_REPLACEMENT_CONSUMER_ACTIVATION_V1', 'CREATE_FIXED_BOOTSTRAP_REPLACEMENT_CONSUMER_ONCE_V1',
    "($pins.deploymentId+'.bootstrap-replacement-consumer-activation.json')", "kind='activation'", 'Assert-InstallGrantAbsent (Get-ActivationContract).target']) assert.ok(signer.includes(fragment))
  for (const fragment of ['ExistingControllerGrant', 'ControllerReuseAuthorization', "kind='replacement'", 'BOOTSTRAP_ENTRY_REPLACEMENT_PAYLOAD.json',
    "($pins.deploymentId+'.bootstrap-install.json')", "@('Invoke-CauseTrailBootstrapEntryReplacement.ps1',$pins.replacementConsumerSha256)"]) assert.ok(!signer.includes(fragment), fragment)
  assert.ok(signer.indexOf('INSTALL_GRANT_EXPLICIT_APPROVED_BINDINGS_REQUIRED') < signer.indexOf('GetRSAPrivateKey($certificate)'))
  assert.ok(signer.indexOf('SIGN_FIXED_CONSUMER_ACTIVATION_ONLY') < signer.indexOf('GetRSAPrivateKey($certificate)'))
})

test('actual generated signer pure payload and raw RSA verifier reject activation scope and byte drift', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'causetrail-activation-signing-'))
  const target = path.join(temporary, 'BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1')
  const commands = path.join(temporary, 'COMMANDS.md')
  await writeFile(target, signer, { flag: 'wx' })
  await writeFile(commands, renderActivationCommands({ signerSha256: createHash('sha256').update(signer).digest('hex'), activationEntrySha256: entryHash }), { flag: 'wx' })
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(root, 'test/bootstrap-replacement-consumer-activation-signing-process.ps1'), '-Signer', target, '-Commands', commands,
    '-BootstrapSource', path.join(ACTIVATION_SIGNING_PINS.planRoot, 'bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1')],
  { encoding: 'utf8', timeout: 30000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const receipt = JSON.parse(result.stdout.trim())
  assert.equal(receipt.status, 'PASS_OFFLINE_CONSUMER_ACTIVATION_SIGNER_HELPERS')
  assert.equal(receipt.productionPrivateKeyCalls, 0)
  assert.equal(receipt.protectedReads, 0)
  assert.ok(receipt.cases >= 8)
})
