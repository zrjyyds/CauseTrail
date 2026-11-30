import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { it } from 'node:test'
import { classifyInstallRecovery, recoveryRoot, originalRoot } from '../scripts/prepare-docker-joint-install-recovery.mjs'
import { checkDockerJointBootstrapPins } from '../scripts/check-docker-joint-bootstrap-pins.mjs'
const sha = b => createHash('sha256').update(b).digest('hex')
const read = p => readFile(p, 'utf8')
const root = path.join(recoveryRoot, 'candidate')
const index = JSON.parse(await read(path.join(recoveryRoot, 'CANDIDATE_FREEZE_INDEX.json')))
const plan = JSON.parse(await read(path.join(root, 'bootstrap-package/BOOTSTRAP_PLAN.json')))

it('fixed initialization and independent readback contracts pass isolated WinPS51 fault injection', () => {
  const r = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.resolve('test/installations-initialization.test.ps1')],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const result = JSON.parse(r.stdout)
  assert.equal(result.pass, 15); assert.equal(result.fail, 0)
})
it('occupied Grant targets and consumed Replacement Claim never acquire authorization through rebinding', () => {
  const state = classifyInstallRecovery({ installations: 'SAFE_PRESENT', controllerGrant: 'PUBLISHED', bootstrapGrant: 'PUBLISHED', replacementClaim: 'CONSUMED' })
  assert.equal(state.state, 'BLOCKED_CONTRACT_MIGRATION'); assert.equal(state.blockers.length, 3)
  assert.equal(state.retryAllowed, false); assert.equal(state.authority, 'NONE')
  const absent = classifyInstallRecovery({ installations: 'SAFE_PRESENT', controllerGrant: 'ABSENT_VERIFIED', bootstrapGrant: 'ABSENT_VERIFIED', replacementClaim: 'ABSENT_VERIFIED' })
  assert.equal(absent.state, 'STILL_REQUIRES_NEW_EXPLICIT_PRODUCTION_AUTHORIZATION')
})
it('actual Plan, registration, manifest and readback bytes close the new fixed bindings', async () => {
  const base = path.join(root, 'bootstrap-package')
  assert.equal(sha(await readFile(path.join(base, 'BOOTSTRAP_PLAN.json'))), index.planSha256)
  const manifest = JSON.parse(await read(path.join(base, plan.taskManifest.source)))
  assert.equal(manifest.registrationSha256, sha(await readFile(path.join(base, 'authority/Register-CauseTrailDockerJointAdmission.ps1'))))
  assert.equal(plan.entrySha256, index.entrySha256)
  for (const pin of plan.files) {
    const b = await readFile(path.join(base, pin.path)); assert.equal(sha(b), pin.sha256, pin.path); assert.equal(b.length, pin.bytes)
  }
  assert.equal(plan.independentReadback.scriptSha256, sha(await readFile(path.join(base, 'authority/Read-DockerJointBootstrap.ps1'))))
})
it('Controller, Worker, Installation and Request retain original raw bytes and semantic identities', async () => {
  for (const rel of ['code/controller.mjs', 'code/runtime/linux-worker.mjs', 'installation.json', 'installation-request.json']) {
    const key = 'bootstrap-package/stable-review-package/' + rel
    assert.equal(sha(await readFile(path.join(root, key))), sha(await readFile(path.join(originalRoot, key))))
  }
  assert.equal(plan.deploymentId, 'c9800698-09dc-42eb-9463-21867b823b79')
  assert.equal(plan.frozen.requestDigest, '82d59e2255f8792553f698ddb98be1abefe08228f302b7e965f76c56e5ced04b')
})
it('Consumer, Operator, fixed Signers and helpers contain the new actual pins and retain old consumption paths', async () => {
  for (const f of ['DEPLOYMENT_OPERATOR.ps1', 'Invoke-DockerJointInstallGrantSigning.ps1', 'DockerJoint.FixedPurposeSigning.ps1', 'docker-joint-fixed-grant-validation.ts']) {
    assert.ok((await read(path.join(root, 'tools', f))).includes(index.planSha256), f)
  }
  const support = await readFile(path.join(root, 'tools/DockerJoint.FixedPurposeSigning.ps1'))
  for (const purpose of ['Finalize', 'SelfTestTask', 'CodingTask']) assert.ok((await read(path.join(root, 'tools/Invoke-DockerJoint' + purpose + 'GrantSigning.ps1'))).includes(sha(support)))
  const consumer = await read(path.join(root, 'consumers/Invoke-CauseTrailBootstrapEntryReplacement.ps1'))
  assert.ok(consumer.includes(index.planSha256)); assert.ok(consumer.includes(index.entrySha256))
  assert.ok(consumer.includes('c9800698-09dc-42eb-9463-21867b823b79.bootstrap-entry-replacement.claim.json'))
  assert.match(consumer, /Assert-ReplacementAbsent|ALREADY|Claim|claim/)
})
it('new consumer rejects the old Plan/entry scope using its unchanged strict field comparator', async () => {
  const file = path.join(root, 'consumers/Invoke-CauseTrailBootstrapEntryReplacement.ps1')
  const command = `$ErrorActionPreference='Stop';$t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$t,[ref]$e);if($e.Count){throw 'PARSE'};foreach($f in @($a.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -cin @('Require-Replacement','Get-ReplacementContract','Assert-ReplacementScope')})){. ([scriptblock]::Create($f.Extent.Text))};$old=Get-ReplacementContract;foreach($n in @('consumerSha256','keyId','hostId','approvalId','issuedAt','expiresAt','expectedTargetSddl','expectedParentSddl','readbackEvidenceSha256')){$old|Add-Member NoteProperty $n 'OFFLINE'};$old.planSha256='49e1ee9d76beeeb2a3395431a4f0ceced903c422c5ded4ffe83c2f4d5915de9e';try{$null=Assert-ReplacementScope $old @{} ('a'*64) ([DateTimeOffset]::UtcNow);throw 'ACCEPTED'}catch{if($_.Exception.Message -cne 'REPLACEMENT_FIXED_SCOPE_REJECTED'){throw}};[Console]::WriteLine('PASS_OFFLINE_OLD_PLAN_REJECTED');exit 0`
  const r = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.equal(r.status, 0, r.stderr)
})
it('actual new Signer input gates and occupied Grant / consumed Claim guards retain their production contracts', () => {
  const r = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.resolve('test/docker-joint-install-recovery-consumers.test.ps1')],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
it('wrong raw Plan digest remains rejected by the existing final-byte checker', async () => {
  await assert.rejects(checkDockerJointBootstrapPins({ planRoot: plan.packageRoot, planSha256: '0'.repeat(64) }), /BOOTSTRAP_FIXED_PIN_MISMATCH/)
})
