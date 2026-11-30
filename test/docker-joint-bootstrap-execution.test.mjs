import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync, createHash, randomUUID, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'

const ps = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-bootstrap-offline-'))
  await writeFile(path.join(root, 'policy.json'), '{"enabled":true,"pin":"old"}')
  await writeFile(path.join(root, 'module.bin'), 'old-module')
  return root
}
async function run(root, operation) {
  const result = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.resolve('test/docker-joint-bootstrap-process.ps1'),
    '-FixtureRoot', root, '-Operation', operation], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
  await writeFile(path.join(root, operation + '-' + randomUUID() + '.result.json'), JSON.stringify({ status: result.status,
    stdout: result.stdout, stderr: result.stderr, signal: result.signal, scope: 'OFFLINE_TEMP_NO_PROTECTED_OPERATION' }))
  return result
}

it('bootstrap defaults to PREPARE and source EXECUTE rejects before protected access', () => {
  const source = path.resolve('scripts/Invoke-DockerJointAdmissionBootstrap.review.ps1')
  const prepared = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', source], { encoding: 'utf8', windowsHide: true })
  assert.equal(prepared.status, 0, prepared.stderr); assert.equal(JSON.parse(prepared.stdout).writes, 0)
  const refused = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', source, '-Mode', 'EXECUTE'], { encoding: 'utf8', windowsHide: true })
  assert.equal(refused.status, 1); assert.match(refused.stderr, /BOOTSTRAP_FIXED_INSTALLED_ENTRY_REQUIRED/)
})

it('actual WinPS strict parser rejects duplicate and case-folded aliases before policy/grant consumption', async () => {
  const result = await run(await fixture(), 'JSON'); assert.equal(result.status, 0, result.stderr)
})

it('FINALIZE structured comparison preserves all approved fields and refuses expanded limits', async () => {
  const result = await run(await fixture(), 'COMPARE'); assert.equal(result.status, 0, result.stderr)
})

it('actual RSA verifier rejects cross-phase, wrong Plan and wrong entry hashes', async () => {
  const root = await fixture(), { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
  const jwk = publicKey.export({ format: 'jwk' }), rsa = { modulus: Buffer.from(jwk.n, 'base64url').toString('base64'), exponent: Buffer.from(jwk.e, 'base64url').toString('base64') }
  const policy = { keyId: 'maintenance-offline', hostId: 'a'.repeat(32), publicKey: rsa,
    publicKeySha256: hash('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + rsa.modulus + '\n' + rsa.exponent) }
  const plan = { deploymentId: randomUUID() }, planHash = 'b'.repeat(64), entryHash = 'c'.repeat(64)
  const payload = { schema: 'causetrail.docker-joint.bootstrap-grant.v1', purpose: 'DOCKER_JOINT_BOOTSTRAP_ONCE_V1', phase: 'INSTALL', environment: 'PRODUCTION',
    deploymentId: plan.deploymentId, planSha256: planHash, entrySha256: entryHash, hostId: policy.hostId, keyId: policy.keyId,
    maximumUses: 1, decision: 'APPROVE', approvalId: 'd'.repeat(32), issuedAt: new Date(Date.now() - 10000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() }
  const bytes = Buffer.from(JSON.stringify(payload)), envelope = { schema: 'causetrail.maintenance.grant.v1', payloadBase64: bytes.toString('base64'), signatureBase64: sign('sha256', bytes, privateKey).toString('base64') }
  await writeFile(path.join(root, 'public-fixture.json'), JSON.stringify({ policy, plan, planHash, entryHash, envelope }))
  const result = await run(root, 'GRANT'); assert.equal(result.status, 0, result.stderr)
})

it('real exclusive Temp writes preserve disabled state at disable/module failures; consumed installation claim survives restart', async () => {
  for (const stage of ['FAIL_AFTER_DISABLE', 'FAIL_AFTER_MODULE', 'UPGRADE']) {
    const root = await fixture(), result = await run(root, stage)
    assert.equal(result.status, 1); assert.match(result.stderr, /INJECTED_AFTER_/)
    assert.equal(JSON.parse(await readFile(path.join(root, 'policy.json'), 'utf8')).enabled, false)
    assert.equal(await readFile(path.join(root, 'module.bin'), 'utf8'), stage === 'FAIL_AFTER_DISABLE' ? 'old-module' : 'new-reviewed-module')
    if (stage === 'UPGRADE') {
      const before = await readFile(path.join(root, 'installation.claim')), restarted = await run(root, 'UPGRADE')
      assert.equal(restarted.status, 1); assert.deepEqual(await readFile(path.join(root, 'installation.claim')), before)
    }
  }
})

it('fixed execution order keeps admission disabled through install and waits for independent Task and installation readbacks', async () => {
  const source = await readFile('scripts/Invoke-DockerJointAdmissionBootstrap.review.ps1', 'utf8')
  const stages = ["$step='DISABLE_OLD_POLICY'", "$step='UPGRADE_MODULE'", "$step='INSTALL_FIXED_FILES'", "$step='INITIALIZE_ED_CUSTODY'",
    "$step='ENABLE_REUSE_ONLY'", "$step='INSTALL_CONTROLLER'", "$step='REGISTER_TASK'", 'WAIT_INDEPENDENT_TASK_READBACK']
  let previous = -1
  for (const stage of stages) { const next = source.indexOf(stage, previous + 1); assert.ok(next > previous, stage); previous = next }
  assert.ok(source.indexOf('Assert-BootstrapInstallationGrant (Read-BootstrapJson') < source.indexOf("$step='DISABLE_OLD_POLICY'"))
  assert.match(source, /BOOTSTRAP_REGISTERED_TASK_PINS_REQUIRED/)
  assert.match(source, /BOOTSTRAP_FINAL_POLICY_STATIC_SCOPE_CHANGED/)
  assert.match(source, /WAIT_INDEPENDENT_INSTALLATION_READBACK/)
  assert.doesNotMatch(source, /Publish-CauseTrailReusableInstallationReadback\s+-/)
  assert.doesNotMatch(source, /Remove-Item|Unregister-ScheduledTask|Start-ScheduledTask/)
})
