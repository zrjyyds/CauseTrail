import { mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createTwoFilesPatch } from 'diff'
import { regularBytes, writeNew, sha, need } from '../src/multi-agent/current-user-authority.js'

const root = process.argv[2], source = process.cwd()
need(process.argv.length === 3 && path.isAbsolute(root), 'REVISION_ROOT_REQUIRED')
const parent = path.resolve(root, '../causetrail-user-install-e2e-20261118-01')
const read = (file: string) => JSON.parse(regularBytes(file).toString('utf8'))
const pin = (file: string) => { const bytes = regularBytes(file); return { path: file, bytes: bytes.length, sha256: sha(bytes) } }
const save = (name: string, value: unknown) => writeNew(path.join(root, name), JSON.stringify(value, null, 2) + '\n')
const same = (p: { path: string; bytes: number; sha256: string }) => {
  const actual = pin(p.path); need(actual.bytes === p.bytes && actual.sha256 === p.sha256, 'REVISION_BYTES_CHANGED:' + p.path); return actual
}
const parentManifest = pin(path.join(parent, 'DELIVERY_PINS.json'))
need(parentManifest.sha256 === '6b48ab0ac067dab2c205a95ac41c3d5e4b4bcb41e3a5ba8db73eadab350b691c', 'PARENT_MANIFEST_CHANGED_STOP')
for (const p of read(parentManifest.path).files) same(p)
const approval = read(path.join(root, 'OWNER_APPROVAL_REQUEST.json')), plan = read(approval.planPath)
need(approval.approved === false && pin(approval.planPath).sha256 === approval.planSha256
  && pin(approval.packagePath).sha256 === approval.packageSha256 && pin(approval.commandPath).sha256 === approval.commandSha256,
  'REVISION_APPROVAL_BYTES_CHANGED')
const build = read(path.join(root, 'BUILD_PROVENANCE.json'))
for (const p of build.inputs) same(p)
for (const p of build.files) same({ ...p, path: path.join(root, 'candidate', p.path) })
const inherited = read(path.join(parent, 'SOURCE_CHANGES.json')).records
const additions = ['test/current-user-automation.test.ts', 'test/current-user-stdin-fixture.mjs',
  'scripts/verify-current-user-stdin.mjs', 'scripts/finalize-current-user-revision.ts']
const records = []
let diff = '', incremental = ''
for (const entry of [...inherited, ...additions.map(relativePath => ({ relativePath, before: null }))]) {
  const relative = entry.relativePath, currentPath = path.join(source, relative), current = regularBytes(currentPath)
  const before = entry.before ? regularBytes(entry.before.path) : Buffer.alloc(0)
  const target = path.join(root, 'after', relative); mkdirSync(path.dirname(target), { recursive: true }); writeNew(target, current)
  records.push({ relativePath: relative, before: entry.before, after: pin(currentPath), afterCopy: pin(target),
    kind: entry.before ? 'WORKSPACE_CANDIDATE' : 'NEW_WORKSPACE_CANDIDATE', installed: false })
  diff += createTwoFilesPatch(entry.before ? 'a/' + relative : '/dev/null', 'b/' + relative,
    before.toString('utf8').replaceAll('\r\n', '\n'), current.toString('utf8').replaceAll('\r\n', '\n'))
}
const oldAutomation = path.join(root, 'before/docker-joint-automation.ts'), newAutomation = path.join(source, 'src/multi-agent/docker-joint-automation.ts')
incremental += createTwoFilesPatch('a/src/multi-agent/docker-joint-automation.ts', 'b/src/multi-agent/docker-joint-automation.ts',
  regularBytes(oldAutomation).toString('utf8'), regularBytes(newAutomation).toString('utf8'))
writeNew(path.join(root, 'MINIMAL_DIFF.patch'), diff)
writeNew(path.join(root, 'REVISION_DIFF.patch'), incremental)
save('SOURCE_CHANGES.json', { branch: execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim(),
  head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), records,
  notes: 'Complete user-install delta against parent before snapshots; existing dirty/untracked work preserved. No commit, reset or branch creation.' })
const preservation = read(path.join(parent, 'SYSTEM_FREEZE_PRESERVATION.json'))
for (const p of preservation.files) same(p)
same(preservation.oldManifest)
for (const p of read(preservation.oldManifest.path).files) same(p)
save('SYSTEM_FREEZE_PRESERVATION.json', { ...preservation, observedAt: new Date().toISOString(), parent: pin(path.join(parent, 'SYSTEM_FREEZE_PRESERVATION.json')) })
const automation = read(path.join(root, 'AUTOMATION_CAPTURE.json')), native = read(path.join(root, 'NATIVE_PREFLIGHT.json'))
const typecheck = read(path.join(root, 'typecheck.capture.json')), launch = read(path.join(root, 'LAUNCH_INTERFACE_VERIFICATION.json'))
const stdin = read(path.join(root, 'stdin-revision-02/STDIN_INTERFACE_VERIFICATION.json'))
need(automation.exitCode === 0 && automation.captureComplete && typecheck.exitCode === 0 && typecheck.captureComplete
  && native.status === 'PASS_OFFLINE' && launch.status === 'PASS_TEST_ONLY' && stdin.status === 'PASS_TEST_ONLY', 'REVISION_CHECK_NOT_PASSED')
save('TARGETED_TEST_RESULTS.json', { status: 'PASS_TEST_ONLY', newAutomationCases: { passed: 4, failed: 0, capture: automation }, typecheck,
  native, launch, stdin, inherited: { manifest: parentManifest, offlineCases: 13,
    dockerValidator: pin(path.join(parent, 'validator-revision-02/real-validator-test/receipt.json')) },
  unaffectedTestsRerun: 0, formalInstallation: false, formalTask: false, modelsCalled: 0,
  preservedFirstFailure: pin(path.join(root, 'STDIN_FIRST_FAILURE.json')),
  failureAnalysis: 'Identical WinPS5.1/native stdin script exits1 with the artificial two-variable environment and exits0 with the inherited launch environment. Revised test inherits normal environment and clears both API keys; no environment values are captured.' })
save('CURRENT_STATE.json', { status: 'BLOCKED_PENDING_OWNER_APPROVAL', approved: false, taskId: plan.taskId, runId: plan.runId,
  installationRoot: plan.installationRoot, productionWrites: 0, userInstallation: false, taskStarted: false,
  supervisorRequests: 0, executorRequests: 0, paidTokens: 0, formalTrustedHost: 'NOT_VERIFIED', formalValidator: 'NOT_VERIFIED',
  checkpoint: 'NOT_VERIFIED', coordinator: 'NOT_VERIFIED', automaticRetries: 0,
  blocker: 'EXPLICIT_OWNER_APPROVAL_FOR_EXACT_USER_INSTALL_TASK_AND_PAID_SCOPE',
  remainingSteps: ['One consolidated approval', 'One scoped install/independent acceptance and live Run', 'Independent result/evidence review'] })
save('AUTHORITATIVE_CANDIDATE.json', { approved: false, onlyCandidate: root, taskId: plan.taskId, runId: plan.runId,
  plan: pin(approval.planPath), package: pin(approval.packagePath), command: pin(approval.commandPath),
  ownerApproval: pin(path.join(root, 'OWNER_APPROVAL_TEXT.md')), parentManifest,
  supersedes: path.join(parent, 'delivery-v3'), reason: 'Pre-execution review found both shared content inspectors still parsed the old fixed Run schema. Old candidate is retained and must not execute.' })
const command = regularBytes(approval.commandPath).toString('utf8')
writeNew(path.join(root, 'COMMAND_ENCODED.txt'), Buffer.from(command, 'utf16le').toString('base64') + '\n')
writeNew(path.join(root, 'START_COMMAND.txt'), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(command, 'utf16le').toString('base64') + '\n')
const changed = records.filter(record => additions.includes(record.relativePath) || record.relativePath === 'src/multi-agent/docker-joint-automation.ts')
const report = `# CauseTrail 用户级候选修订与集中授权材料

MAINLINE_ALIGNMENT_CHECK = ALIGNED_WITH_BLOCKERS

当前状态 BLOCKED_PENDING_OWNER_APPROVAL。首次正式联合 E2E 尚未执行。
本轮补齐候选自动审阅到最终 Checkpoint 的新 Run schema 接口，并验证一次启动输入和失败退出；没有重新研究 High 权限。
系统级安装、ROOT、Authority、Policy、Grant、Claim、生产 DLL及历史证据保持冻结。

唯一有效候选：${root}
Task：${plan.taskId}
Run：${plan.runId}
分支/HEAD：${execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim()} / ${execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()}

修复前两个共享审阅入口仍用旧固定 Run schema，必然拒绝新用户 Run。现在按显式 schema 标识选择严格解析器，旧 schema及其固定 Run约束未放宽。4项增量测试直接调用两个真实检查入口，覆盖新 Run接受、跨 Run拒绝、未知schema/旧Run约束及独立证据缺失/未清理拒绝。
13项既有新用户安全测试和真实双容器 Validator 10项检查按父清单继承，不重跑。真实Docker证据只属于 PASS_TEST_ONLY，不代表正式Run或模型输出。类型检查、SID1002/Medium8192原生只读preflight、WinPS5.1 x64语法和错误摘要外层exit1通过。
无副作用stdin测试确认WinPS到Node可传递输入：正确输入exit0、拒绝输入exit73，两项完整捕获。首个夹具人工删减环境导致exit1的日志及同脚本环境对照均保留；修订测试继承正常启动环境并清空两项API Key。没有修改ExecutionPolicy。

新用户级安装、普通进程独立Inspector、Owner CreateNew Claim、现有Registry/Router、Supervisor/Executor、Trusted Host、DockerSandboxExecutor、Independent Validator、Checkpoint及Coordinator调用链见父报告及CALL_CHAIN_REVIEW.json。修订包构建来源绑定所有实际bundle输入，全部当前源码修改前后身份见SOURCE_CHANGES.json。旧系统Grant不转换为新用户用途。用户级合同不声称抵御任意同SID宿主恶意进程；不可信代码仅在无宿主凭据/socket/验收状态的隔离容器运行。

程序：${plan.installationRoot}
配置/状态/日志：${plan.dataRoot}
授权窗口：${plan.issuedAt} — ${plan.expiresAt}
申请文件：${path.join(root, 'OWNER_APPROVAL_TEXT.md')}，approved=false。
一次授权用途分别为用户安装与独立接受、Admission/FINALIZE、TaskGrant/启动、付费Supervisor、付费Executor、独立验证/Checkpoint/Coordinator。模型gpt-6.1-sol / deepseek-v4-pro-0813，总221056 tokens，最多3+8次，45分钟，一个候选，自动重试0，不扩预算。Token估算和服务商usage台账不构成服务商强制金额上限，具体风险在固定审批全文中明示。

Plan ${approval.planPath}
SHA256 ${approval.planSha256}
Package ${approval.packagePath}
SHA256 ${approval.packageSha256}
Command ${approval.commandPath}
SHA256 ${approval.commandSha256}
COMMAND_ENCODED.txt/START_COMMAND.txt只编码同一冻结COMMAND字节；未授权不得执行。收到覆盖精确材料的一次明确Owner授权后，在范围内连续执行，不逐阶段重复确认。

本次修订文件：
${changed.map(record => `${record.after.path} | ${record.after.bytes} bytes | SHA256 ${record.after.sha256}`).join('\n')}

父T0/冻结候选：${parent}；父清单SHA256 ${parentManifest.sha256}，155项原始字节复核一致。父delivery-v3因已确认schema遗漏作废为待执行候选，原文件保留，不覆盖。59项既有生产内容绑定、41项成功载荷、两个已消费Claim、生产旧DLL及第07轮证据均读回一致。本轮正式安装、Task、模型调用及付费tokens均0；Controller正式接受、真实双模型、同一新Run的Trusted Host/Validator/Checkpoint/Coordinator均NOT_VERIFIED。

最少剩余步骤：一次明确Owner授权 → 连续执行固定用户级安装/独立接受/正式Run → 独立审阅真实证据。任何失败或未知状态保留首错及已消费状态，不自动重试。不能预先宣称正式E2E通过。
完整文件绝对路径、大小和SHA256见DELIVERY_PINS.json；源码修改身份见SOURCE_CHANGES.json，父报告只作为历史事实引用，本修订报告优先。知识库未写入，当前尚未执行正式Run；历史failure dataset仅只读核对，未改写冻结数据或冒充CodingTrial Capture。
`
writeNew(path.join(root, 'FINAL_REPORT.md'), report)
function walk(dir: string): string[] { return readdirSync(dir, { withFileTypes: true }).flatMap(item => {
  need(!item.isSymbolicLink(), 'REVISION_REPARSE_STOP'); const file = path.join(dir, item.name); return item.isDirectory() ? walk(file) : [file]
}) }
const files = walk(root).sort().map(pin)
save('DELIVERY_PINS.json', { schema: 'causetrail.current-user.revision.delivery.v1', approved: false, authoritativeCandidate: root,
  runId: plan.runId, parentManifest, fileCount: files.length, files, exclusion: 'This manifest itself; own digest reported separately.' })
for (const p of files) same(p)
console.log(JSON.stringify({ status: 'BLOCKED_PENDING_OWNER_APPROVAL', fileCount: files.length,
  report: pin(path.join(root, 'FINAL_REPORT.md')), manifest: pin(path.join(root, 'DELIVERY_PINS.json')),
  plan: pin(approval.planPath), package: pin(approval.packagePath), command: pin(approval.commandPath) }))
