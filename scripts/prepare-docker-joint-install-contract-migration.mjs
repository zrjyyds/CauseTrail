import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputs = path.resolve(source, '../outputs')
export const migrationRoot = path.join(outputs, 'causetrail-install-contract-migration-20261112')
export const pathFixRoot = path.join(outputs, 'causetrail-install-contract-migration-path-fix-20261112')
const inherited = path.join(outputs, 'causetrail-install-recovery-binding-20261112')
const sha = b => createHash('sha256').update(b).digest('hex')
const pin = async filename => ({ path: filename, sha256: sha(await readFile(filename)) })
async function readPin(filename, expected) {
  let p = path.resolve(filename)
  while (p) { assert.ok(!(await lstat(p)).isSymbolicLink(), 'MIGRATION_REPARSE_REJECTED'); const q = path.dirname(p); if (q === p) break; p = q }
  const b = await readFile(filename); assert.equal(sha(b), expected, 'MIGRATION_INHERITED_RAW_PIN:' + filename); return b
}
export async function prepareContractMigration({ completeOrdinaryDraft = false, fixedPathCorrection = false } = {}) {
  assert.ok(!(completeOrdinaryDraft && fixedPathCorrection), 'MIGRATION_FIXED_PATH_CANDIDATE_MUST_BE_NEW')
  const targetRoot = fixedPathCorrection ? pathFixRoot : migrationRoot
  let priorDraftBackup = null
  if (completeOrdinaryDraft) {
    await assert.rejects(lstat(path.join(migrationRoot, 'DELIVERY_FREEZE_INDEX.json')), { code: 'ENOENT' }, 'MIGRATION_ALREADY_FROZEN_NO_REBUILD')
    const prior = JSON.parse(await readFile(path.join(migrationRoot, 'BUILD_RESULT.json')))
    assert.equal(prior.status, 'FIXED_CONTRACT_CANDIDATE_BUILT_NOT_AUTHORIZED')
    priorDraftBackup = path.join(migrationRoot, 'unfrozen-draft-' + new Date().toISOString().replaceAll(/[:.]/g, ''))
    await mkdir(priorDraftBackup)
    for (const f of [...prior.files, prior.request]) { await readPin(f.path, f.sha256); await copyFile(f.path, path.join(priorDraftBackup, path.basename(f.path)), 1) }
    await copyFile(path.join(migrationRoot, 'BUILD_RESULT.json'), path.join(priorDraftBackup, 'BUILD_RESULT.json'), 1)
  } else await assert.rejects(lstat(targetRoot), { code: 'ENOENT' }, 'MIGRATION_OUTPUT_EXISTS_PRESERVE_NO_OVERWRITE')
  const difference = await readPin(path.join(inherited, 'FIXED_RECOVERY_CONTRACT_DIFFERENCE.json'), 'f201fe8aea8736dfc6254d216d9d41bab7f2de0c23b798cd87864f75b39c43f9')
  const freezeBytes = await readPin(path.join(inherited, 'CANDIDATE_FREEZE_INDEX.json'), 'e0ccdddac7df0c36a5a3e8afe918a6a72d3e0b0d874b21b7ca95ca2f798c0c4a')
  const freeze = JSON.parse(freezeBytes)
  for (const f of freeze.files) await readPin(f.path, f.sha256)
  const sourceConsumer = path.join(source, 'scripts/Invoke-CauseTrailInstallRecoveryMaintenance.ps1')
  const sourceSigner = path.join(source, 'scripts/Invoke-CauseTrailInstallRecoverySigning.ps1')
  const consumer = await readFile(sourceConsumer), signerTemplate = await readFile(sourceSigner)
  if (fixedPathCorrection) {
    assert.ok(consumer.toString('utf8').includes("entry='" + path.join(targetRoot, 'INSTALL_RECOVERY_CONSUMER.ps1') + "'"), 'MIGRATION_FIXED_CODE_PATH_REQUIRED')
    assert.ok(signerTemplate.toString('utf8').includes("$root='" + migrationRoot + "'"), 'MIGRATION_RUNTIME_OUTPUT_PATHS_MUST_STAY_FIXED')
    await readPin(path.join(migrationRoot, 'INSTALL_RECOVERY_CONSUMER.ps1'), '83754df8462081a358e06885b7bc49900009608f99b12bdcf26fd048a29f1b14')
  }
  const signer = Buffer.from(signerTemplate.toString('utf8').replace('__RECOVERY_CONSUMER_SHA256__', sha(consumer)))
  assert.ok(!signer.toString().includes('__RECOVERY_CONSUMER_SHA256__'))
  // Only the INSTALL signer adapter changes; inherited 106-file candidate is read-only.
  let pair = (await readPin(path.join(inherited, 'candidate/tools/Invoke-DockerJointInstallGrantSigning.ps1'), '3583096732dd6f96f79d223bc8b73fbe7d076dadacaf0cfc066522bf59f8e1bb')).toString('utf8')
  const marker = "        $certificate=Get-Item -LiteralPath ('Cert:\\CurrentUser\\My\\'+$pins.certificateThumbprint) -ErrorAction Stop"
  assert.equal(pair.split(marker).length, 2, 'MIGRATION_PAIR_GATE_ANCHOR')
  const gate = `        # New scopes do not make CreateNew absence alone a retirement proof.
        $recoveryEntry='${path.join(targetRoot, 'INSTALL_RECOVERY_CONSUMER.ps1')}'
        $recoveryEntrySha='${sha(consumer)}'
        $recoveryBytes=Read-InstallGrantLocked $recoveryEntry $recoveryEntrySha $held
        $recoveryTokens=$null;$recoveryErrors=$null;$recoveryAst=[Management.Automation.Language.Parser]::ParseInput($script:InstallGrantUtf8.GetString($recoveryBytes),[ref]$recoveryTokens,[ref]$recoveryErrors)
        Require-InstallGrant (@($recoveryErrors).Count -eq 0) 'INSTALL_RECOVERY_CONSUMER_PARSE_REJECTED'
        foreach($f in @($recoveryAst.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]})){. ([scriptblock]::Create($f.Extent.Text))}
        $script:RMUtf8=$script:InstallGrantUtf8
        Initialize-RMReuse $held
        $null=Read-RMBundle (Get-RMContract 'RETIRE_INSTALL_PAIR') $inputs.policy $recoveryEntrySha $held
        $null=Read-RMBundle (Get-RMContract 'UPGRADE_BOOTSTRAP') $inputs.policy $recoveryEntrySha $held
        Require-InstallGrant ($bindings.controllerApprovalId -cnotin @('08a39d26d78c41d881c0357c009b93ae','3f31853a91024ebdaf9c2180fb21f48d') -and $bindings.bootstrapApprovalId -cnotin @('08a39d26d78c41d881c0357c009b93ae','3f31853a91024ebdaf9c2180fb21f48d')) 'INSTALL_RECOVERY_OLD_APPROVAL_REUSE_REJECTED'
`
  pair = pair.replace(marker, gate + marker)
  if (!completeOrdinaryDraft) await mkdir(targetRoot)
  const files = []
  for (const [name, bytes] of [['INSTALL_RECOVERY_CONSUMER.ps1', consumer], ['FIXED_INSTALL_RECOVERY_SIGNER.ps1', signer], ['RECOVERED_INSTALL_PAIR_SIGNER.ps1', pair]]) {
    const filename = path.join(targetRoot, name); await writeFile(filename, bytes, { flag: completeOrdinaryDraft ? 'w' : 'wx' }); files.push(await pin(filename))
  }
  const request = { schema: 'causetrail.install-t0.fixed-contract-migration-request.v1', status: 'CANDIDATE_ONLY_STOP_BEFORE_NEW_PRODUCTION_AUTHORIZATION', productionApproval: false,
    deploymentId: freeze.deploymentId, inheritedContractDifferenceSha256: sha(difference), inheritedFreezeIndexSha256: sha(freezeBytes), inheritedCandidateUnmodified: true, files,
    firstExecutionTrust: 'External independent approval of exact hash-locked fixed configuration-maintenance code, followed by separate existing SID1032 RSA grants. The switches/reference/High token do not grant authorization. No deployed generic dispatcher accepts these new purposes automatically.',
    approvals: [
      { scope: 'EXACT_FIXED_ENTRY_TRUST_ESTABLISHMENT', entry: files[0], effect: 'Only two enumerated operations for current Deployment; ordinary entry allowed only by separately approved external configuration-maintenance trust boundary.', approved: false },
      { scope: 'RETIRE_EXPIRED_UNCONSUMED_INSTALL_PAIR', purpose: 'CAUSETRAIL_EXPIRED_INSTALL_PAIR_RETIREMENT_V1', objects: [{ sha256: '8ed72a7c7bbae32de455f3af18e8f796291f6013edcc418318de8f7a83e52772', path: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\approvals\\82d59e2255f8792553f698ddb98be1abefe08228f302b7e965f76c56e5ced04b.json' }, { sha256: 'c3ba774202743fca8ab30d156293373ad714c763232f5fb5a60d6750480bc10b', path: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\approvals\\c9800698-09dc-42eb-9463-21867b823b79.bootstrap-install.json' }], notBeforeUtc: '2026-11-12T14:32:07.430Z', effect: 'Fresh dedicated RSA authorization plus High one-use Claim, both verified durable protected archives before retiring exact original exclusive handles; no INSTALL Claim removal or overwrite.', approved: false },
      { scope: 'FIXED_CURRENT_TO_RECOVERY_BOOTSTRAP_UPGRADE', purpose: 'CAUSETRAIL_INSTALL_T0_BOOTSTRAP_UPGRADE_V1', oldSha256: freeze.changed.find(f => f.path.endsWith('bootstrap-source\\Invoke-DockerJointAdmissionBootstrap.ps1')).oldSha256, newSha256: freeze.entrySha256, planSha256: freeze.planSha256, effect: 'Separate RSA authorization and new dedicated one-use recovery Claim; retain original consumed replacement Claim/custody, verify their exact protected source state; create exactly the two absent operator-log children beneath the new upgrade custody (High: SYSTEM/BA FullControl; reviewer: SYSTEM/BA/SID1032 FullControl) to preserve old INSTALL T0 logs; temporary Policy disable and exact original restore via existing transaction, no automatic rollback.', approved: false },
      { scope: 'NEW_INSTALL_PAIR_SIGN_AND_INSTALL', signer: files[2], effect: 'Only after protected retirement and upgrade readbacks. Same Request/Deployment and same original CreateNew publication targets. Separate fresh payload approvals and High INSTALL authorization.', approved: false },
    ], approvalId: null, issuedAt: null, expiresAt: null, automaticRetry: false, productionOperations: 0, productionKeyCalls: 0 }
  if (fixedPathCorrection) {
    request.fixedPathCorrection = { previousConsumerSha256: '83754df8462081a358e06885b7bc49900009608f99b12bdcf26fd048a29f1b14', codeRoot: targetRoot, runtimeArtifactRoot: migrationRoot, outputPathsUnchanged: true, oldApprovalCoversNewBytes: false, historicalT0FirstLeaf: 'NOT_VERIFIED', productionObserveExecuted: false }
  }
  await writeFile(path.join(targetRoot, 'AUTHORIZATION_REQUEST.json'), JSON.stringify(request, null, 2) + '\n', { flag: completeOrdinaryDraft ? 'w' : 'wx' })
  const result = { status: 'FIXED_CONTRACT_CANDIDATE_BUILT_NOT_AUTHORIZED', files, request: await pin(path.join(targetRoot, 'AUTHORIZATION_REQUEST.json')), inheritedFreezeIndexSha256: sha(freezeBytes), priorDraftBackup, protectedOperations: 0 }
  await writeFile(path.join(targetRoot, 'BUILD_RESULT.json'), JSON.stringify(result, null, 2) + '\n', { flag: completeOrdinaryDraft ? 'w' : 'wx' })
  if (fixedPathCorrection) await buildPathFixHandoffs(result)
  return result
}

async function buildPathFixHandoffs(build) {
  const priorIndex = JSON.parse(await readPin(path.join(migrationRoot, 'DELIVERY_FREEZE_INDEX.json'), '274ed52ab1b0a0dfc9c7cfd9b179e26cea971093e5b08d3f689e99fa462c4657'))
  const [consumer, signer, pair] = build.files
  const priorPins = new Map(priorIndex.files.map(f => [path.basename(f.path), f]))
  const replacements = []
  for (const f of build.files) {
    const prior = priorPins.get(path.basename(f.path))
    await readPin(prior.path, prior.sha256)
    replacements.push([prior.path, f.path], [prior.sha256, f.sha256])
  }
  async function copyBound(name) {
    const prior = priorPins.get(name)
    let text = (await readPin(prior.path, prior.sha256)).toString('utf8')
    for (const [before, after] of replacements) text = text.replaceAll(before, after)
    assert.ok(text.includes("$root='" + migrationRoot + "'"), 'MIGRATION_HANDOFF_FIXED_RUNTIME_ROOT')
    const target = path.join(pathFixRoot, name)
    await writeFile(target, text, { flag: 'wx' })
    const f = await pin(target)
    replacements.push([prior.path, f.path], [prior.sha256, f.sha256])
    return f
  }
  const helper = await copyBound('PREPARE_HANDOFF.ps1')
  const factory = await copyBound('INSTALL_HANDOFF_FACTORY.ps1')
  // Reuse the exact reviewed command body; only bind the new fixed entry bytes.
  const helperText = await readFile(helper.path, 'utf8')
  const bodies = [...helperText.matchAll(/\$body=@'\r?\n([\s\S]*?)\r?\n'@/g)]
  assert.equal(bodies.length, 1, 'MIGRATION_FIXED_WRAPPER_TEMPLATE')
  const wrappers = []
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  for (const action of ['RETIRE_INSTALL_PAIR', 'UPGRADE_BOOTSTRAP']) {
    for (const mode of ['OBSERVE', 'READBACK']) {
      const ref = 'CauseTrail/configuration/install-t0-recovery/c9800698-09dc-42eb-9463-21867b823b79/' + action + '/v1'
      const args = `-Mode ${mode} -Purpose ${action} -ApprovedEntrySha256 ${consumer.sha256} -ExplicitAuthorizationReference '${ref}' -AcknowledgeExplicitConfigurationAuthorization`
      const body = bodies[0][1].replaceAll('__ENTRY__', consumer.path).replaceAll('__ENTRY_SHA__', consumer.sha256).replaceAll('__FLAGS__', '-NoLogo -NoProfile -NonInteractive').replaceAll('__ARGUMENTS__', args)
      assert.ok(!/__ENTRY|__FLAGS__|__ARGUMENTS__/.test(body), 'MIGRATION_UNBOUND_COMMAND')
      const target = path.join(pathFixRoot, `${mode}_${action}_COMMAND.ps1`)
      await writeFile(target, body, { flag: 'wx' })
      wrappers.push({ ...await pin(target), mode, operation: action })
    }
  }
  let commands = (await readPin(priorPins.get('IDENTITY_COMMANDS.md').path, priorPins.get('IDENTITY_COMMANDS.md').sha256)).toString('utf8')
  for (const [before, after] of replacements) commands = commands.replaceAll(before, after)
  for (const wrapper of wrappers) {
    const ref = 'CauseTrail/configuration/install-t0-recovery/c9800698-09dc-42eb-9463-21867b823b79/' + wrapper.operation + '/v1'
    const direct = `& '${ps}' -NoLogo -NoProfile -NonInteractive -File '${consumer.path}' -Mode ${wrapper.mode} -Purpose ${wrapper.operation} -ApprovedEntrySha256 ${consumer.sha256} -ExplicitAuthorizationReference '${ref}' -AcknowledgeExplicitConfigurationAuthorization`
    assert.ok(commands.includes(direct), 'MIGRATION_DOCUMENTED_FIXED_COMMAND_REQUIRED')
    commands = commands.replace(direct, `& '${ps}' -NoLogo -NoProfile -NonInteractive -File '${wrapper.path}'`)
  }
  const prefix = `# 路径参数修复后的固定恢复候选\n\nMAINLINE_ALIGNMENT_CHECK = ALIGNED_WITH_BLOCKERS\n\n本包未授权、未执行任何 OBSERVE。以下命令只在对应新批准后执行，不是本轮离线验收步骤。不要求为证明原T0运行High探针。旧授权不覆盖新代码；首次信任来自独立批准精确入口SHA及固定范围，代码自身检查不构成授权。\n\n代码目录为 ${pathFixRoot}，全部运行回执、PREPARED及一次执行命令仍在原固定 ${migrationRoot}。任何已有文件均保留并停止，不换路径绕过CreateNew。历史T0第一底层异常不能追溯确认。普通PREPARE与交接生成由Codex处理，用户只承担无合法自动派发通道的身份执行。\n\n| 固定外层入口 | SHA256 |\n|---|---|\n${wrappers.map(f => `| ${f.path} | ${f.sha256} |`).join('\n')}\n\n`
  await writeFile(path.join(pathFixRoot, 'IDENTITY_COMMANDS.md'), prefix + commands, { flag: 'wx' })
  const artifactNames = ['RETIRE_INSTALL_PAIR_SNAPSHOT.json', 'UPGRADE_BOOTSTRAP_SNAPSHOT.json', 'RETIRE_INSTALL_PAIR_READBACK.json', 'UPGRADE_BOOTSTRAP_READBACK.json', 'RETIRE_INSTALL_PAIR_PREPARED', 'UPGRADE_BOOTSTRAP_PREPARED', 'INSTALL_PAIR_PREPARED', 'RETIRE_INSTALL_PAIR_EXECUTE_COMMAND.ps1', 'UPGRADE_BOOTSTRAP_EXECUTE_COMMAND.ps1', 'INSTALL_EXECUTE_HANDOFF.ps1']
  const present = new Map((await readdir(migrationRoot, { withFileTypes: true })).map(f => [f.name, f]))
  const artifactState = []
  for (const name of artifactNames) {
    const p = path.join(migrationRoot, name), item = present.get(name)
    if (!item) artifactState.push({ path: p, state: 'ABSENT_AT_ORDINARY_DIRECTORY_ENUMERATION' })
    else { assert.ok(!item.isSymbolicLink(), 'MIGRATION_EXISTING_RUNTIME_REPARSE_STOP'); artifactState.push({ path: p, state: 'EXISTS_PRESERVED_STOP_BEFORE_USE', ...(item.isFile() ? await pin(p) : {}) }) }
  }
  const inheritedTests = [
    { path: path.join(migrationRoot, 'VALIDATION_RESULT.json'), sha256: '46c4d09270fb4cd4cc98c998a1c76741abd3f6226abb8c4ad4603930b963fd35', scope: '47 contract and 5 original binding cases inherited; not rerun' },
    { path: path.join(outputs, 'causetrail-install-observe-root-cause-20261112/snapshot-arguments-final.stdout.raw'), sha256: '5bb90a8046d6c1ccd39d7b96f12b4be7256541263f46e607bd059875eb0168c0', scope: '8 argument fix cases inherited; not rerun' },
    { path: path.join(outputs, 'causetrail-install-observe-root-cause-20261112/diagnostic-interface.stdout.raw'), ...(await pin(path.join(outputs, 'causetrail-install-observe-root-cause-20261112/diagnostic-interface.stdout.raw'))), scope: '8 affected diagnostic interface cases inherited; not rerun' },
  ]
  for (const f of inheritedTests) await readPin(f.path, f.sha256)
  const record = { schema: 'causetrail.install-recovery.path-correction-bindings.v1', productionApproval: false, codeRoot: pathFixRoot, runtimeArtifactRoot: migrationRoot,
    consumer, signer, pair, helper, factory, wrappers, runtimeArtifacts: artifactState, inheritedTests,
    sourceFiles: await Promise.all(['scripts/Invoke-CauseTrailInstallRecoveryMaintenance.ps1', 'scripts/Invoke-CauseTrailInstallRecoverySigning.ps1', 'scripts/prepare-docker-joint-install-contract-migration.mjs'].map(p => pin(path.join(source, p)))),
    request: build.request, historicalT0FirstLeaf: 'NOT_VERIFIED', protectedStateReadOrChanged: false, productionObserveInvocations: 0, productionOperations: 0 }
  await writeFile(path.join(pathFixRoot, 'FILES_AND_BINDINGS.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
}

export async function freezePathFixCandidate() {
  const validation = JSON.parse(await readFile(path.join(pathFixRoot, 'VALIDATION_RESULT.json')))
  assert.equal(validation.state, 'PASS_OFFLINE')
  assert.equal(validation.productionObserveInvocations, 0)
  const files = []
  for (const item of await readdir(pathFixRoot, { withFileTypes: true })) {
    assert.ok(item.isFile() && !item.isSymbolicLink(), 'MIGRATION_FREEZE_FILE_ONLY')
    assert.notEqual(item.name, 'DELIVERY_FREEZE_INDEX.json', 'MIGRATION_ALREADY_FROZEN_NO_REBUILD')
    files.push(await pin(path.join(pathFixRoot, item.name)))
  }
  const sources = ['scripts/Invoke-CauseTrailInstallRecoveryMaintenance.ps1', 'scripts/Invoke-CauseTrailInstallRecoverySigning.ps1', 'scripts/prepare-docker-joint-install-contract-migration.mjs', 'test/install-recovery-path-fix-binding.test.ps1', 'test/install-recovery-path-fix-binding.test.mjs']
  for (const name of sources) files.push(await pin(path.join(source, name)))
  const index = { schema: 'causetrail.install-t0.fixed-contract-delivery-index.v1', status: 'PASS_OFFLINE_STOP_BEFORE_NEW_PRODUCTION_AUTHORIZATION', files,
    inheritedCandidateFreezeSha256: 'e0ccdddac7df0c36a5a3e8afe918a6a72d3e0b0d874b21b7ca95ca2f798c0c4a', previousConsumerSha256: '83754df8462081a358e06885b7bc49900009608f99b12bdcf26fd048a29f1b14', outputPathsUnchanged: true,
    historicalT0FirstLeaf: 'NOT_VERIFIED', productionApproval: false, productionObserveInvocations: 0, productionOperations: 0 }
  await writeFile(path.join(pathFixRoot, 'DELIVERY_FREEZE_INDEX.json'), JSON.stringify(index, null, 2) + '\n', { flag: 'wx' })
  return pin(path.join(pathFixRoot, 'DELIVERY_FREEZE_INDEX.json'))
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv.length === 2 || (process.argv.length === 3 && ['--complete-ordinary-draft', '--prepare-path-fix-candidate', '--freeze-path-fix-candidate'].includes(process.argv[2])))
  const operation = process.argv[2] === '--freeze-path-fix-candidate' ? freezePathFixCandidate() : prepareContractMigration({ completeOrdinaryDraft: process.argv[2] === '--complete-ordinary-draft', fixedPathCorrection: process.argv[2] === '--prepare-path-fix-candidate' })
  operation.then(r => console.log(JSON.stringify(r))).catch(e => { console.error(e); process.exitCode = 1 })
}
