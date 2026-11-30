import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, open, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { generateDockerJointCustodyMaterial } from '../scripts/docker-joint-custody-init.review.mjs'

const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const initializer = path.resolve('scripts/Initialize-CauseTrailDockerJointEdCustody.review.ps1')
const runPS = script => spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  { windowsHide: true, encoding: 'utf8', timeout: 15000 })

it('default PREPARE performs no protected reads or key creation and direct EXECUTE input is rejected', () => {
  const result = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', initializer], { windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.mode, 'PREPARE'); assert.equal(value.keysGenerated, 0); assert.equal(value.protectedPathsRead, 0)
  const denied = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', initializer, '-Mode', 'EXECUTE'], { windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.notEqual(denied.status, 0)
})

it('plain caller JSON cannot invoke the protected initializer', () => {
  const result = runPS(`$ErrorActionPreference='Stop';. '${initializer}';try{Invoke-CauseTrailDockerJointCustodyInitialization ([pscustomobject]@{planSha256='a'})}catch{[Console]::Error.WriteLine($_.Exception.Message);exit 7}`)
  assert.equal(result.status, 7)
  assert.match(result.stderr, /DOCKER_JOINT_CUSTODY_BOOTSTRAP_AUTHORITY_REQUIRED/)
  assert.equal(result.stdout, '')
})

it('PowerShell syntax and in-memory private ACL contain only Administrators and SYSTEM without inheritance', () => {
  const result = runPS(`$ErrorActionPreference='Stop';$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile('${initializer}',[ref]$tokens,[ref]$errors);if($errors.Count){throw $errors[0].Message};. '${initializer}';foreach($directory in @($false,$true)){$acl=New-CauseTrailCustodySecurity $directory;if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne 'S-1-5-32-544' -or -not $acl.AreAccessRulesProtected){throw 'BAD_OWNER'};$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));if($rules.Count -ne 2){throw 'BAD_RULE_COUNT'};foreach($rule in $rules){if($rule.IdentityReference.Value -cnotin @('S-1-5-18','S-1-5-32-544') -or $rule.IsInherited -or [int]$rule.FileSystemRights -ne [int][Security.AccessControl.FileSystemRights]::FullControl){throw 'BAD_RULE'}}};[Console]::WriteLine('OFFLINE_IN_MEMORY_ACL_ONLY')`)
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /OFFLINE_IN_MEMORY_ACL_ONLY/)
})

it('temporary Ed material is real and its secret buffer is cleared after consumption', async () => {
  let secretReference, readback
  const publicValue = await generateDockerJointCustodyMaterial('offline-custody', async secret => {
    secretReference = secret
    const key = createPrivateKey(secret)
    assert.equal(key.asymmetricKeyType, 'ed25519')
    readback = createPublicKey(key).export({ type: 'spki', format: 'der' })
  })
  assert.deepEqual(Object.keys(publicValue), ['keyId', 'publicKeySpki', 'publicKeySha256'])
  assert.equal(publicValue.publicKeySha256, createHash('sha256').update(readback).digest('hex'))
  assert.equal(secretReference.every(byte => byte === 0), true)
  assert.equal(JSON.stringify(publicValue).includes('PRIVATE KEY'), false)
})

it('offline CreateNew interruption preserves existing material and repeat initialization cannot overwrite', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-custody-offline-'))
  const keyPath = path.join(root, 'temporary-offline-key.pem')
  let secretReference
  await assert.rejects(generateDockerJointCustodyMaterial('offline-interrupted', async secret => {
    secretReference = secret
    const file = await open(keyPath, 'wx')
    try { await file.writeFile(secret); await file.sync() } finally { await file.close() }
    throw new Error('OFFLINE_INJECT_AFTER_FLUSH')
  }), /OFFLINE_INJECT_AFTER_FLUSH/)
  const prior = await readFile(keyPath)
  assert.equal(createPrivateKey(prior).asymmetricKeyType, 'ed25519')
  assert.equal(secretReference.every(byte => byte === 0), true)
  await assert.rejects(generateDockerJointCustodyMaterial('offline-repeat', async secret => { await writeFile(keyPath, secret, { flag: 'wx' }) }), { code: 'EEXIST' })
  assert.deepEqual(await readFile(keyPath), prior)
})

it('fixed helper rejects an ordinary source invocation before generating material', () => {
  const result = spawnSync(process.execPath, ['scripts/docker-joint-custody-init.review.mjs', 'CauseTrailDockerJointCustody-' + 'a'.repeat(32), 'offline-source'],
    { windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.equal(result.status, 1); assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'DOCKER_JOINT_CUSTODY_HELPER_FAILED\n')
})
