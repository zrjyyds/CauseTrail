import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile, lstat, realpath, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Inherit existing Controller/Validator bytes. Only compile the existing native
// helper offline in the ordinary new candidate; no protected entry is executed.
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputs = path.resolve(source, '../outputs'), target = process.argv[2]
assert.equal(process.argv.length, 3)
assert.ok(target && path.isAbsolute(target) && path.resolve(target) === target)
assert.ok(path.relative(outputs, target) && !path.relative(outputs, target).startsWith('..'))
assert.equal(await realpath(path.dirname(target)), path.dirname(target))
await mkdir(target)
const parent = path.dirname(target)
const sha = b => createHash('sha256').update(b).digest('hex')
const canonical = v => v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
    : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
const artifacts = new Map(), sourcePins = new Map()
async function input(p, systemTcb = false) {
  // Windows servicing hardlinks are allowed only for explicitly pinned compiler
  // TCB inputs, never for candidate code or installation sources.
  const s = await lstat(p); assert.ok(s.isFile() && (systemTcb || s.nlink === 1) && !s.isSymbolicLink())
  assert.equal((await realpath(p)).toLowerCase(), p.toLowerCase())
  const b = await readFile(p), after = await lstat(p)
  assert.equal(s.size, b.length); assert.equal(s.mtimeMs, after.mtimeMs)
  sourcePins.set(p, { path: p, bytes: b.length, sha256: sha(b) }); return b
}
async function put(n, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
  const p = path.join(target, n); await mkdir(path.dirname(p), { recursive: true })
  await writeFile(p, bytes, { flag: 'wx' })
  artifacts.set(n.replaceAll('\\', '/'), { path: n.replaceAll('\\', '/'), bytes: bytes.length, sha256: sha(bytes) })
  return sha(bytes)
}
async function document(n, s) { await writeFile(path.join(parent, n), s, { flag: 'wx' }) }
const base = path.join(outputs, 'causetrail-single-user-v2-implementation-20261115/candidate-final')
const baseBytes = await input(path.join(base, 'PACKAGE_PINS.json'))
assert.equal(sha(baseBytes), '4e69dc51ccc90cc06c0b448aafb870e076d8654fe77ad2d5210ce9d7e913132c')
const old = JSON.parse(baseBytes), oldPlan = JSON.parse(await input(path.join(base, 'authority/FIRST_TRUST_PLAN.json')))
const replacements = new Set(['Invoke-ApprovedStep.ps1', 'authority/Invoke-CauseTrailFirstTrustV2.ps1', 'authority/CauseTrail.Maintenance.psm1', 'authority/controller-package-v2.json', 'authority/FIRST_TRUST_PLAN.json'])
for (const pin of old.artifacts) {
  const b = await input(path.join(base, pin.path)); assert.equal(sha(b), pin.sha256); assert.equal(b.length, pin.bytes)
  if (!replacements.has(pin.path)) await put(pin.path, b)
}
const script = n => input(path.join(source, 'scripts', n))
await script('prepare-causetrail-authority-v2.mjs')
await put('Invoke-ApprovedStep.ps1', await script('Invoke-CauseTrailV2ApprovedStep.ps1'))
await put('authority/Invoke-CauseTrailFirstTrustV2.ps1', await script('Invoke-CauseTrailFirstTrustV2.ps1'))
const fragments = []
for (const n of ['CauseTrail.Maintenance.psm1', 'Controller.Reuse.Maintenance.review.ps1', 'DockerJoint.Delegation.Maintenance.review.ps1', 'SingleUser.Authority.V2.ps1']) fragments.push(await script(n))
const native = fragments[0].toString('utf8').match(/Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/)
assert.ok(native, 'EXISTING_NATIVE_HELPER_REQUIRED')
const buildRoot = path.join(target, 'native-build')
await mkdir(buildRoot)
const cs = path.join(buildRoot, 'CauseTrail.Maintenance.Native.cs')
await writeFile(cs, native[1], { flag: 'wx' })
const compiler = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
const reference = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\System.dll'
const cb = await input(compiler, true), cfg = await input(compiler + '.config', true), rb = await input(reference, true)
assert.equal(sha(cb), 'eca02e6b15cde93009a59a3d129d5a77fb5008f2e1cf62cf573b6737c747ecc3')
assert.equal(sha(cfg), '2d4610ade011e530d817dd3ba4fc787e5dc0c2297cc520c30a643b8fb13f9093')
const dll = path.join(buildRoot, 'CauseTrail.Maintenance.Native.dll')
const args = ['/nologo', '/noconfig', '/target:library', '/platform:x64', '/optimize+', '/debug-', '/out:' + dll, '/reference:' + reference, cs]
const env = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: buildRoot, TMP: buildRoot }
assert.equal(await realpath(buildRoot), buildRoot)
assert.ok((await lstat(buildRoot)).isDirectory() && !(await lstat(buildRoot)).isSymbolicLink())
const compile = spawnSync(compiler, args, { cwd: buildRoot, env, windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] })
const stdout = compile.stdout || Buffer.alloc(0), stderr = compile.stderr || Buffer.alloc(0)
await writeFile(path.join(buildRoot, 'compiler.stdout.raw.log'), stdout, { flag: 'wx' })
await writeFile(path.join(buildRoot, 'compiler.stderr.raw.log'), stderr, { flag: 'wx' })
if (compile.error || compile.status !== 0 || compile.signal || stderr.length) {
  await writeFile(path.join(buildRoot, 'FAILURE.json'), JSON.stringify({ status: compile.status, signal: compile.signal, error: String(compile.error), retry: false }), { flag: 'wx' })
  throw new Error('NATIVE_COMPILATION_FAILED_PRESERVE_NO_RETRY')
}
const helper = await readFile(dll)
const nativeSha = await put('authority/CauseTrail.Maintenance.Native.dll', helper)
const helperPin = { path: 'CauseTrail.Maintenance.Native.dll', bytes: helper.length, sha256: nativeSha }
await put('authority/CauseTrail.Maintenance.psm1', Buffer.concat([Buffer.from("$script:V2NativeHelperSha256='" + nativeSha + "'\r\n"), ...fragments.flatMap(b => [b, Buffer.from('\r\n')])]))
const pkg = JSON.parse(await input(path.join(base, 'authority/controller-package-v2.json')))
pkg.stableDeployment.packageRoot = path.join(target, 'stable-review-package')
await put('authority/controller-package-v2.json', canonical(pkg))
const issued = Date.now()
const codeExecution = { nativeHelper: helperPin, claimPath: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority.CODE.claim.json',
  codeEvidenceRoot: path.join(parent, 'protected-CODE-01'), inspectorEvidenceRoot: path.join(parent, 'protected-INSPECT_CODE-01'),
  candidateRoot: target, confirmTimeoutSeconds: 300, executionTimeoutSeconds: 120, runtimeCompilation: 'FORBIDDEN_OFFLINE_PINNED_HELPER_ONLY',
  childProcessLimit: 1, stderrPolicy: 'EMPTY_REQUIRED' }
const plan = { ...oldPlan, files: [...artifacts.values()].filter(p => p.path.startsWith('authority/') && !p.path.endsWith('.dll')).map(p => ({ ...p, path: p.path.slice(10) })),
  sourcePins: [...sourcePins.values()], issuedAt: new Date(issued).toISOString(), expiresAt: new Date(issued + 8 * 3600000).toISOString(), codeExecution }
assert.equal(plan.files.length, 15)
const planSha256 = await put('authority/FIRST_TRUST_PLAN.json', canonical(plan))
const nativeBuild = { schema: 'causetrail.native-offline-build.v2', runtimeCompilation: false, compiler, compilerSha256: sha(cb), compilerConfigSha256: sha(cfg), reference, referenceSha256: sha(rb),
  arguments: args, environment: env, cwd: buildRoot, timeoutMs: 60000, exitCode: compile.status, stdoutSha256: sha(stdout), stderrSha256: sha(stderr),
  sourceSha256: sha(Buffer.from(native[1])), helper: helperPin, files: [] }
for (const n of await readdir(buildRoot)) {
  const b = await readFile(path.join(buildRoot, n)); nativeBuild.files.push({ path: path.join(buildRoot, n), bytes: b.length, sha256: sha(b) })
}
await put('NATIVE_BUILD.json', canonical(nativeBuild))
const pins = { ...old, candidate: target, planSha256, firstTrustEntrySha256: artifacts.get('authority/Invoke-CauseTrailFirstTrustV2.ps1').sha256,
  codeRepair: 'B1_B5_PINNED_PIPE_NO_RUNTIME_COMPILER', nativeHelper: helperPin, artifacts: [...artifacts.values()], sourcePins: [...sourcePins.values()],
  issuedAt: plan.issuedAt, expiresAt: plan.expiresAt, inheritedPackageSha256: sha(baseBytes), highCngAclAdmission: 'NOT_VERIFIED', productionOperationsExecuted: 0 }
for (const p of sourcePins.values()) assert.equal(sha(await readFile(p.path)), p.sha256, 'SOURCE_DRIFT')
const packageSha256 = await put('PACKAGE_PINS.json', canonical(pins))
const launcherSha = artifacts.get('Invoke-ApprovedStep.ps1').sha256
function command(step) {
  const loader = "\n$ErrorActionPreference='Stop'\n$held=[Collections.Generic.List[IDisposable]]::new()\nfunction B([string]$p,[string]$expected){\n $f=[IO.File]::Open($p,'Open','Read','Read');$held.Add($f);$m=[IO.MemoryStream]::new()\n try{$f.CopyTo($m);$v=$m.ToArray()}finally{$m.Dispose()}\n $h=[Security.Cryptography.SHA256]::Create()\n try{if(([BitConverter]::ToString($h.ComputeHash($v))).Replace('-','').ToLowerInvariant() -cne $expected){throw 'STOP_APPROVED_BYTES_MISMATCH'}}finally{$h.Dispose()}\n return ,$v\n}\ntry{\n $np='__HELPER_PATH__';$ns='__NATIVE_SHA__';$lp='__LAUNCHER_PATH__'\n $n=B $np $ns\n if('CauseTrailMaintenanceTokenV1' -as [type]){throw 'STOP_FRESH_PROCESS_REQUIRED'}\n $null=[Reflection.Assembly]::Load($n)\n foreach($p in @($np,$lp)){\n  $d=Split-Path -Parent $p\n  while($d){$held.Add([CauseTrailMaintenanceTokenV1]::HoldDirectory($d));$next=Split-Path -Parent $d;if($next -ceq $d){break};$d=$next}\n }\n [CauseTrailMaintenanceTokenV1]::AssertFile($held[0].SafeFileHandle,$np)\n $v=B $lp '__LAUNCHER_SHA__';[CauseTrailMaintenanceTokenV1]::AssertFile($held[$held.Count-1].SafeFileHandle,$lp)\n & ([scriptblock]::Create([Text.UTF8Encoding]::new($false,$true).GetString($v))) -CandidateRoot '__CANDIDATE__' -ApprovedPackageSha256 '__PACKAGE_SHA__' -Step '__STEP__' -EvidenceRoot '__EVIDENCE__' -ExternalApprovalReference 'OWNER-REPLACE_WITH_REAL_APPROVAL' -LoadedNativeSha256 $ns\n}finally{foreach($h in $held){$h.Dispose()}}\n"
  const literal = loader.replaceAll('__HELPER_PATH__', path.join(target, 'authority', helperPin.path)).replaceAll('__NATIVE_SHA__', nativeSha)
    .replaceAll('__LAUNCHER_PATH__', path.join(target, 'Invoke-ApprovedStep.ps1')).replaceAll('__LAUNCHER_SHA__', launcherSha)
    .replaceAll('__CANDIDATE__', target).replaceAll('__PACKAGE_SHA__', packageSha256).replaceAll('__STEP__', step)
    .replaceAll('__EVIDENCE__', step === 'CODE' ? codeExecution.codeEvidenceRoot : codeExecution.inspectorEvidenceRoot)
  return "$loader = @'\n" + literal + "\n'@\n& 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -ExecutionPolicy RemoteSigned -NoLogo -NoProfile -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($loader)))\nif ($LASTEXITCODE -ne 0) { throw 'STOP_PRESERVE_NO_RETRY_NO_NEXT_STAGE' }\n"
}
const fence = String.fromCharCode(96).repeat(3)
await document('COMMANDS.md', '# CODE repair commands: NOT AUTHORIZED\n\n同 SID 真实 High 控制台。先独立批准本 literal loader、Package/Plan/Launcher/Helper 的精确 SHA。将 OWNER-REPLACE_WITH_REAL_APPROVAL 改成已存在的对应步骤外部批准编号；不得读取候选 loader 文件再按路径执行。确认 300s，执行 120s。两进程 Process RemoteSigned；不修改持久 Policy，不使用 Bypass/Unblock-File。运行时无编译器及编译临时文件。\n\n## CODE（单独批准）\n\n' + fence + 'powershell\n' + command('CODE') + fence + '\n\n## INSPECT_CODE（CODE 退出后另行批准，新 High 进程）\n\n' + fence + 'powershell\n' + command('INSPECT_CODE') + fence + '\n\n任何失败、stderr 非空、日志/RESULT 不完整、Job 未清空、既有/部分状态均停止。保留现场，不自动 kill、重试、清理、回滚。UNKNOWN 禁止下一步。文件系统故障无法落盘时保留控制台首错，不返回成功。CODE/Inspector 不授权 ROOT、Key 生成、签署、Policy、Admission 或 Task。Inspector 只读检查命名 Key/Task 不存在，仅 CreateNew 冻结固定读回。\n\nPackage SHA256: ' + packageSha256 + '\n\nPlan SHA256: ' + planSha256 + '\n')
const dirs = [path.dirname(plan.authorityRoot), plan.authorityRoot, path.dirname(plan.controlRoot), plan.controlRoot,
  ...['state', 'approvals', 'task-grants', 'independent-readbacks', 'installations', 'run-receipts'].map(n => plan.controlRoot + '\\' + n)]
const auth = { schema: 'causetrail.code-repair-authorization.v2', approved: false, packageSha256, planSha256,
  sid: plan.dailySid, highAdministratorsAndSystemAreTCB: true, candidate: target,
  scopes: [{ id: 'PROCESS_SCRIPT_POLICY', approved: false, scope: 'Fixed outer WinPS51 and pipe child use Process RemoteSigned. Environment can be inherited; Job limit=1 prevents descendants. No persistent Policy mutation.' },
    { id: 'CODE', approved: false, exactOuterLiteral: path.join(parent, 'COMMANDS.md'), launcherSha256: launcherSha, helper: helperPin,
      directories: dirs.concat([codeExecution.codeEvidenceRoot]), codeFiles: plan.files.map(p => ({ path: plan.authorityRoot + '\\' + p.path, sha256: p.sha256 })),
      additionalFiles: [plan.authorityRoot + '\\' + helperPin.path, plan.authorityRoot + '\\single-user-v2-plan.json', plan.controlRoot + '\\code-installed-v2.json', plan.controlRoot + '\\state\\first-trust-CODE.result.json', codeExecution.claimPath],
      ownerDacl: 'BA owner; protected DACL SYSTEM/BA FA, daily SID RX; directories OICI. New objects only.',
      evidenceRoot: codeExecution.codeEvidenceRoot, runtimeCompiler: 'NONE', runtimeTemporaryWrites: [], timeoutSeconds: 120, confirmationSeconds: 300 },
    { id: 'INSPECT_CODE', approved: false, newHighProcessAfterInstallerExit: true, evidenceRoot: codeExecution.inspectorEvidenceRoot,
      evidenceDirectoryOwnerDacl: 'New BA owner, protected SYSTEM/BA FA and daily SID RX; no preexisting directory accepted.',
      publications: ['code-v2.json', 'code.stdout.raw.log', 'code.stderr.raw.log', 'code.RESULT.json'].map(n => plan.controlRoot + '\\independent-readbacks\\' + n).concat([plan.controlRoot + '\\state\\first-trust-INSPECT_CODE.result.json']),
      noKeyTaskPolicyMutation: true, readOnlyOsChecks: ['named machine CNG Key absence', 'fixed scheduled Task absence'] }],
  offlineCompilerBuild: path.join(target, 'NATIVE_BUILD.json'), noAutomaticKillRetryRollback: true, stoppedOrUnknownMeansNoNextStage: true,
  forbiddenScopes: ['ROOT', 'CONFIRM', 'ENABLE', 'SIGN', 'ADMISSION', 'TASK_START', 'PAID_MODEL'], productionAcceptance: 'NOT_VERIFIED' }
await document('AUTHORIZATION_REQUEST.json', canonical(auth))
await document('ENTRY_SHA256.md', '# Exact repair entries\n\n' + [...artifacts.values()].filter(p => p.path === 'Invoke-ApprovedStep.ps1' || p.path.startsWith('authority/')).map(p => path.join(target, p.path) + '\nSHA256 ' + p.sha256 + '\n').join('\n'))
await document('FIRST_TRUST_PLAN.json', canonical(plan))
await document('PACKAGE_PINS.json', canonical(pins))
const handoff = []
for (const n of ['COMMANDS.md', 'AUTHORIZATION_REQUEST.json', 'ENTRY_SHA256.md', 'FIRST_TRUST_PLAN.json', 'PACKAGE_PINS.json']) {
  const b = await readFile(path.join(parent, n)); handoff.push({ path: path.join(parent, n), bytes: b.length, sha256: sha(b) })
}
await document('HANDOFF_PINS.json', canonical({ approved: false, files: handoff, candidate: target, packageSha256, planSha256 }))
process.stdout.write(JSON.stringify({ candidate: target, packageSha256, planSha256, nativeSha, runtimeCompilation: false, inheritedControllerValidator: true, protectedOperations: 0 }) + '\n')
