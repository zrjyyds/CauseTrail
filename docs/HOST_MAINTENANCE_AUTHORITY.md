# CauseTrail 最小宿主维护入口：实施与人工配置契约

本文是操作说明，不是 JIT 申请、维护批准或宿主安全验收。当前只完成普通源码及 TEST_ONLY 逻辑；真实维护入口、专用批准密钥、权威维护 SID 和受保护消费状态没有配置，正式部署必须保持 BLOCKED。以下宿主配置命令本轮均未执行，必须另获一次明确的配置授权，且配置授权不包含部署。

## 实际入口与边界

唯一拟安装入口是 `C:\Program Files\CauseTrailMaintenanceAuthority\v1\invoke-causetrail-maintenance.ps1`，仅由 64 位 Windows PowerShell 5.1、NoProfile 人工启动。它导入同目录 `CauseTrail.Maintenance.psm1`，按固定外部策略校验请求和冻结依赖，再验证独立维护签名、读取当前进程令牌、占用状态，最后在同一受信任进程中调用唯一冻结 Launcher。它不是服务、数据库或第二套 Controller。

生产入口没有自定义策略路径、信任公钥、消费目录或模拟身份参数。源码目录运行会拒绝。普通输出中的 package-binding 不是信任根；信任根来自用户安装并保护的包外代码与策略。策略中的代码摘要仅用于安装完整性复核，不能替代安装者对初始代码及公钥指纹的独立确认。

授权用途固定为 `CAUSETRAIL_HOST_MAINTENANCE_V1`，操作固定为 `DEPLOY_FROZEN_JOINT_TEST_ONLY`。使用 WinPS5.1 可直接验证的 RSA-3072 或更长密钥、SHA256/PKCS1 签名，签名覆盖 UTF-8 payload 原始字节；测试用 Node 生成内存中的独立测试密钥，没有把 Coding/Reviewer 私钥用于维护。payload 严格比较字段数量、类型和值，包括 hostId、Task/Run、批准 ID、维护 SID、全部目录、申请/package-binding/SCOPE/ACL/FREEZE/索引/脚本摘要、有效窗口、单次使用、零重试、零角色启动及零模型调用。新签名域不改变既有 Coding 签名协议。

`Get-MaintenanceContext` 从最终 FreezeRoot 读取实际文件，继承旧冻结校验器的路径、摘要、时效和交叉绑定规则。它检查请求字段位置而不是全文搜索变量；检查 13 项资产、465 项构建输入记录、6 项初始文件及 13 条 ACL 规则，并对实际资产和初始文件读盘校验。构建输入的内容级审查仍由既有维护正文中的 build-contract 门禁负责，不把这里只核对输入记录数和合同摘要说成重做构建验收。Run 索引仍来自 RunRoot，索引的 REQUEST_ONLY_NOT_SIGNED 不再作为批准摘要。

生成器同时在 Launcher 和部署正文最前部加入固定模块位置及私有派发阶段检查。只允许 CLAIMED → Launcher → Deployment 一次顺序推进；源码模块、同名伪模块、直接脚本和旧的未接线 Launcher 不属于有效入口。批准身份来自已验签上下文；部署正文自产的 authorization-record 仍仅是执行证据。历史冻结文件不修改，它们不被新维护入口接受。

读取依赖时持有禁止修改/删除共享的文件句柄，逐级检查 reparse，并持有经句柄最终路径核对的祖先目录句柄，直至本次派发结束。状态目录在占用时也被固定。不要因此声称能够阻止拥有完全宿主管理员权限的恶意主体。

一次性消费使用固定状态目录下以请求 SHA256 命名的 CreateNew 独占文件，并在派发之前 Flush(true)。已存在、部分写入或损坏的 claim 一律拒绝，不解析为“未使用”。并发只允许一个占用者。失败、进程退出或崩溃不删除 claim；新的批准 ID 也不能重用同一个请求。撤销标记在占用前及占用后检查；已经开始的执行不提供异步取消或授权恢复。证明范围是进程崩溃和重放，不是磁盘损坏、恶意备份回滚或任意物理故障 exactly-once。

入口记录 claim、dispatch 原始 stdout/stderr/退出码、result 或 error。claim 同时保存验签时批准凭据的原始字节及公共密钥材料，避免批准文件后来变化导致审计丢失；其中没有私钥。真实维护正文的 Evidence 路径仍由本冻结绑定。即使返回码为零，入口只报告 DISPATCH_RETURNED_INDEPENDENT_ACCEPTANCE_REQUIRED，不宣称 Owner/DACL/Authz 或联合 E2E 已验收。

## 必须由用户确认的主体与权限

候选维护账户仅为 `安安\86155`，SID `S-1-5-21-4275230604-61085315-700931950-1001`。它不是默认获批身份；必须由用户在配置中显式选择。入口要求准确 SID、有效管理员角色、提升令牌、高完整性 `S-1-16-12288`，以及令牌具备 SeRestorePrivilege。门禁只读令牌，不启用特权；既有 DeploymentAccess 在批准的维护正文内临时启用/还原所需特权。

维护 SID 禁止使用 1032/1033/1034/1035/1036 角色身份。独立批准者必须与维护者不同，禁止使用 Executor1033、Validator1034、Controller1035、Candidate1036；是否为现有 Reviewer1032 另行授予维护专用用途，由用户决定，不复用其旧签名密钥或权限。无需默认新增账户。

| 资源 | 控制主体及权限 |
| --- | --- |
| 包外入口、模块和 maintenance-policy.json | SYSTEM、Administrators 写；独立批准者只读/执行；所有者 BA；其他普通 Agent 不得写 |
| 维护专用私钥 | 独立批准者自己的 CurrentUser 证书私钥，非导出；维护者和 Executor 不获得私钥；真实密钥隔离仍需另行验收 |
| approvals 目录 | SYSTEM、Administrators 完全控制；明确批准者 Modify，可发布签名 grant；普通 Executor/角色没有写权限 |
| state 目录及 claim/result/error | SYSTEM、Administrators 完全控制；批准者仅目录读取属性/权限用于审阅，不得创建、删除或修改 claim |
| 目标版本 | 仅本次冻结 SCOPE/ACL_PLAN，仍由旧维护正文执行原有边界检查 |

这是对非提升 Executor/角色的应用和 OS 权限边界，不是对完全管理员的隔离。批准后的维护正文与 Host 同处受信任提升进程；不能声称这段管理员代码在 OS 层没有修改状态的能力。它必须是用户逐摘要批准的可信代码。若普通 Agent 本身持有与维护者相同的提升令牌，则“不允许 Agent 改写状态”的前提不成立，必须先调整实际操作安排并验收，不能把本次逻辑 PASS 当隔离 PASS。

## 一次配置授权包：两个身份下的人工步骤

以下命令仅是待批准的操作方案。不得从文档自动执行。配置授权需逐项确认维护 SID、批准 SID、独立取得的公钥指纹、两个源码摘要、以下六个新目录及其 Owner/DACL。两种主体的操作属于同一配置变更单，不应由 Agent 代替输入密码或确认 UAC。任何目录已存在就停止，不覆盖、不清理、不改变 Program Files/ProgramData 既有祖先 ACL。

### 1. 独立批准者：生成专用密钥并交付公共材料

仅在用户批准创建真实密钥后，以选定批准者的交互身份运行。证书须使用独立的维护用途名称；当前工程没有执行这一步。

~~~powershell
$ErrorActionPreference = 'Stop'
$approverSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$publicExport = Read-Host 'New public-material JSON absolute path'
if (Test-Path -LiteralPath $publicExport) { throw 'PUBLIC_EXPORT_ALREADY_EXISTS' }
$cert = New-SelfSignedCertificate -Type Custom -Subject 'CN=CauseTrail Host Maintenance Approval V1' -CertStoreLocation 'Cert:\CurrentUser\My' -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyUsage DigitalSignature -KeyExportPolicy NonExportable -KeySpec Signature -Provider 'Microsoft Software Key Storage Provider'
$rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($cert)
try { $parameters = $rsa.ExportParameters($false) } finally { $rsa.Dispose() }
$publicKey = [ordered]@{modulus=[Convert]::ToBase64String($parameters.Modulus); exponent=[Convert]::ToBase64String($parameters.Exponent)}
$utf8 = [Text.UTF8Encoding]::new($false)
$sha = [Security.Cryptography.SHA256]::Create()
try { $fingerprint = ([BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$publicKey.modulus+[char]10+$publicKey.exponent)))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
$public = [ordered]@{approverSid=$approverSid; certificateThumbprint=$cert.Thumbprint; publicKey=$publicKey; publicKeySha256=$fingerprint}
[IO.File]::WriteAllText($publicExport, ($public | ConvertTo-Json -Depth 8), $utf8)
$public | ConvertTo-Json -Depth 8
~~~

证书 thumbprint 用于批准者本地选定私钥；维护入口 pin 的是上面专用编码的 SHA256 公钥指纹，不是证书 thumbprint，也不是 Coding 的 SPKI 指纹。批准者通过独立渠道向配置操作者确认该公钥指纹及 SID，不应仅信任待安装包附带的公钥文件。

### 2. 配置操作者：仅安装经人工核对的入口和保护状态

在用户亲自确认的管理员 WinPS5.1 终端执行；运行前关闭同等提升权限的普通 Agent 工作流。此处输入的源码摘要必须来自人工审查后的交付，而不是在脚本中自动计算后当成批准。

~~~powershell
$ErrorActionPreference = 'Stop'
$source = 'D:\MiniCode\minicode-reproduction\source\scripts'
$maintainerSid = Read-Host 'Explicitly approved maintenance SID'
$approverSid = Read-Host 'Independent approver SID'
$publicPath = Read-Host 'Independently verified public-material JSON'
$expectedKey = Read-Host 'Public-key SHA256 confirmed through independent channel'
$moduleHash = Read-Host 'Reviewed CauseTrail.Maintenance.psm1 SHA256'
$entryHash = Read-Host 'Reviewed invoke-causetrail-maintenance.ps1 SHA256'
if ($maintainerSid -notmatch '^S-1-5-21-(\d+-){3}\d+$' -or $maintainerSid -match '-(1032|1033|1034|1035|1036)$' -or $approverSid -notmatch '^S-1-5-21-(\d+-){3}\d+$' -or $approverSid -match '-(1033|1034|1035|1036)$' -or $maintainerSid -ceq $approverSid) { throw 'PRINCIPALS_NOT_APPROVED' }
$public = Get-Content -LiteralPath $publicPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($public.approverSid -cne $approverSid -or $public.publicKeySha256 -cne $expectedKey) { throw 'PUBLIC_ANCHOR_MISMATCH' }
$hashes = [ordered]@{'CauseTrail.Maintenance.psm1'=$moduleHash; 'invoke-causetrail-maintenance.ps1'=$entryHash}
foreach ($name in $hashes.Keys) { if ($hashes[$name] -cnotmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath (Join-Path $source $name) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $hashes[$name]) { throw 'SOURCE_DIGEST_MISMATCH' } }
if ((Read-Host 'Type CONFIGURE_MAINTENANCE_ONLY to confirm; no deployment') -cne 'CONFIGURE_MAINTENANCE_ONLY') { throw 'USER_CANCELLED' }
$anchorParent = 'C:\Program Files\CauseTrailMaintenanceAuthority'
$anchor = Join-Path $anchorParent 'v1'
$controlParent = 'C:\ProgramData\CauseTrailMaintenanceAuthority'
$control = Join-Path $controlParent 'v1'
$state = Join-Path $control 'state'
$approvals = Join-Path $control 'approvals'
$paths = @($anchorParent,$anchor,$controlParent,$control,$state,$approvals)
foreach ($directory in $paths) { if (Test-Path -LiteralPath $directory) { throw ('CONFIGURATION_PATH_EXISTS:'+ $directory) } }
foreach ($directory in $paths) {
    $sddl = 'O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
    if ($directory -ceq $state) { $sddl += '(A;;0x20080;;;'+$approverSid+')' }
    elseif ($directory -ceq $approvals) { $sddl += '(A;OICI;0x1301bf;;;'+$approverSid+')' }
    else { $sddl += '(A;OICI;GRGX;;;'+$approverSid+')' }
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorSddlForm($sddl)
    [IO.Directory]::CreateDirectory($directory, $security) | Out-Null
}
foreach ($name in $hashes.Keys) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination (Join-Path $anchor $name) -ErrorAction Stop }
$runId = '7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6'
$policy = [ordered]@{schema='causetrail.maintenance.policy.v1'; environment='PRODUCTION'; enabled=$false; hostId=[Guid]::NewGuid().ToString('N'); keyId=('maintenance-'+[Guid]::NewGuid().ToString('N')); approverSid=$approverSid; maintenanceSid=$maintainerSid; publicKey=$public.publicKey; publicKeySha256=$expectedKey; codeHashes=$hashes; taskId=('CAUSETRAIL_JOINT_TEST_ONLY_'+$runId); runId=$runId; runRoot=('D:\MiniCode\minicode-reproduction\outputs\next-safe-recovery-'+$runId); target=('C:\Program Files\MiniCodeJointController\versions\joint-test-'+$runId+'-r2')}
$policyPath = Join-Path $anchor 'maintenance-policy.json'
[IO.File]::WriteAllText($policyPath, ($policy | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
foreach ($file in @((Join-Path $anchor 'CauseTrail.Maintenance.psm1'),(Join-Path $anchor 'invoke-causetrail-maintenance.ps1'),$policyPath)) {
    $security = Get-Acl -LiteralPath $file
    $security.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    Set-Acl -LiteralPath $file -AclObject $security
}
foreach ($name in $hashes.Keys) { if ((Get-FileHash -LiteralPath (Join-Path $anchor $name) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $hashes[$name]) { throw 'INSTALLED_DIGEST_MISMATCH' } }
$paths | ForEach-Object { Get-Acl -LiteralPath $_ | Select-Object Path,Owner,Sddl }
~~~

该安装方案默认 enabled=false。用户独立核验安装代码摘要、公钥、Owner/DACL、非维护身份不可写、批准者私钥隔离、维护令牌后，才能在同一已批准配置变更单中将该策略 enabled 改为 true。不能仅因配置文件存在就启用；这些真实配置检查本轮 NOT_VERIFIED。不要调用部署来测试配置。

公钥内容的 SHA256 也必须按步骤 1 的相同公式独立重算；入口在每次验签时再次重算。若安装副本变更，旧代码摘要立即失效，必须重新审查，不自动重钉摘要。

### 3. 配置验收后，每次 JIT 的独立批准流程

此步骤不属于本轮，也不意味着旧申请可以复用。首先使用接线后的候选生成器，再通过既有 JIT 机制产生新的两小时申请；保持原 Run，旧维护包不得就地改写。

以独立批准者身份，在固定模块中调用只读 review，显示完整 payload，并人工查看同一请求及 ACL_PLAN；随后选定维护专用证书，输入精确请求摘要确认，签发 detached grant。它不改写申请、package-binding 或 Run 索引，不制造摘要循环。

~~~powershell
$ErrorActionPreference = 'Stop'
$env:PSModulePath = 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules'
$anchor = 'C:\Program Files\CauseTrailMaintenanceAuthority\v1'
Import-Module (Join-Path $anchor 'CauseTrail.Maintenance.psm1')
$freeze = Read-Host 'New reviewed FreezeRoot'
$requestHash = Read-Host 'New reviewed request SHA256'
$thumbprint = Read-Host 'Maintenance-only certificate thumbprint'
$payload = Get-CauseTrailMaintenanceReview -FreezeRoot $freeze -RequestSha256 $requestHash -ApprovalId ([Guid]::NewGuid().ToString('N'))
$payload | Format-List *
Get-Content -LiteralPath (Join-Path $freeze 'authorization-request-final\ACL_PLAN.json') -Raw -Encoding UTF8
if ((Read-Host 'Type DEPLOY_ONCE followed by a space and the full request SHA256') -cne ('DEPLOY_ONCE '+$requestHash)) { throw 'USER_CANCELLED' }
$cert = Get-Item -LiteralPath ('Cert:\CurrentUser\My\'+$thumbprint)
$privateKey = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
$bytes = [Text.UTF8Encoding]::new($false).GetBytes(($payload | ConvertTo-Json -Depth 12 -Compress))
try { $signature = $privateKey.SignData($bytes, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1) } finally { $privateKey.Dispose() }
$grant = [ordered]@{schema='causetrail.maintenance.grant.v1'; payloadBase64=[Convert]::ToBase64String($bytes); signatureBase64=[Convert]::ToBase64String($signature)}
$grantPath = 'C:\ProgramData\CauseTrailMaintenanceAuthority\v1\approvals\'+$requestHash+'.json'
$stream = [IO.File]::Open($grantPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try { $content=[Text.UTF8Encoding]::new($false).GetBytes(($grant | ConvertTo-Json -Compress)); $stream.Write($content,0,$content.Length); $stream.Flush($true) } finally { $stream.Dispose() }
~~~

选择错误证书只能得到验签拒绝，不能自动退回其他密钥。独立批准者需亲自核对证书公钥与已安装指纹；批准凭据不能由 Agent 代签。批准者还需能够只读访问本次冻结材料；若现有权限不满足，先明确该新冻结目录的最小读取授权，不扩大历史输出祖先 ACL。签名和高完整性都不自动批准角色启动或模型调用。

用户随后在已批准维护 SID 的提升终端中使用唯一入口（此处仅为未来格式，不是当前可执行授权）：

~~~powershell
& 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File 'C:\Program Files\CauseTrailMaintenanceAuthority\v1\invoke-causetrail-maintenance.ps1' -FreezeRoot '<new explicitly approved FreezeRoot>' -RequestSha256 '<new explicitly approved SHA256>'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
~~~

入口在验证和占用后明确设置 CAUSETRAIL_DEPLOYMENT_PACKAGE_ROOT、CAUSETRAIL_DEPLOYMENT_OUTPUT；调用者不能用环境变量改变它们。部署后仍须独立验证实际对象摘要、Owner/DACL/继承/reparse、SID1035/1036/1034 Authz，不能以入口退出零作为成功。

## 拒绝、撤销与失败回退

配置中任意步骤失败：立即停止，保留新建资源及错误，维持 enabled=false；不自动删除、重试或放宽权限。不修改 Program Files、ProgramData 的既有祖先，不触碰 Runtime/v33/历史 Evidence。需要修复这些新资源时另行确认具体对象，不能递归清理。

已启用策略需要停止新派发时，由配置操作者在受保护策略中设 enabled=false；单项撤销可由同一可信状态操作者以 CreateNew 创建 `state\<requestSHA256>.revoked`。这不撤回已经开始的 worker，也不清除 claim。失败或崩溃后保留 claim/result/error/dispatch 和部署 Evidence；不得删除 claim、恢复旧备份或重新签同一请求来重试。

## 离线验收命令与证明范围

`node --import tsx --test test/execution-maintenance-authority.test.ts` 使用现有 node:test/tsx，调用真实 WinPS5.1。测试密钥只在 Node 内存生成；磁盘上仅 TEST_ONLY 公钥、模拟签名及样本，不持久化私钥。普通临时目录的 fixture 与正式 Run 目录隔离，生产包、目标和真实授权均不运行。

测试覆盖缺批准、错误签名/用途/Run/摘要/目标/ACL/操作、时效、身份/提升/完整性/所需特权、并发、重放、部分 claim、失败与进程退出 86、撤销、历史 stage 隔离、申请必填字段、候选生成接线、直接入口拒绝及文件句柄/测试路径边界。合法样本仅进入模块内固定模拟器，绝不执行 fixture 的包内代码，更不执行正式 Launcher。模拟入口只接受当前用户 LocalApplicationData\Temp 下的独立 fixture，并核对规范化路径；安装到正式锚点后该测试适配入口禁用。

真实私钥托管、保护目录 ACL、维护 SID/令牌、实际生产派发与部署后 Authz 仍为 NOT_VERIFIED/BLOCKED。离线 PASS 不把模块作用域当 OS 隔离，也不证明未安装的外部锚点已经存在。当前 Task/Run、生产资产和历史证据未因本次测试被改写。

## 同 Run 的 r2 目标绑定（2026-10-31）

上述初始离线结论保留其历史范围。当前任务继承用户已经完成的维护配置验收；旧部署目标的 36 个对象及已消费请求保持原样。普通源码中的生产目标现精确限定为原版本名加 -r2，不接受任意后缀、覆盖既有目标或重用旧请求。首次安装模板的目标随之更新；已有安装不得重跑首次配置命令。

候选生成器显式接受 -VersionRoot 指定这个 r2 目标，复用原 Bundle 和构建输入，只通过既有 createTTLRunner、canonicalJson 和 sha256Canonical 重建路径相关内容。未冻结候选没有申请文件，授权起止时间为空。正式窗口仍只能由后续独立授权的 -FormalFreeze -ValidityHours 2 生成。

新 LAUNCH_REVIEW_INDEX.json 位于候选/冻结目录，binding.reviewIndex.relativeToFreezeRoot 固定为这个文件名；原 Run 根索引保留为 binding.historicalReviewIndex，其原始字节摘要继续校验。新索引绑定新目标、Task/Run、内容摘要及历史索引摘要。历史 FREEZE_INDEX 异常不被改写或自动判为通过。

受保护更新须由 SID1001 另获授权：只更新原路径中的模块文件及策略的 target、对应模块 codeHashes。可信入口、公钥、keyId、hostId、两个 SID、runRoot、Task/Run、Owner/DACL 与 state 全部保留。模块和策略不是一个原子写入，必须在禁止派发的维护窗口内按既有失败安全方式临时禁用，并取得排他访问；任何锁失败、摘要或权限差异立即停止，不强关持锁进程。两文件读回一致后才可恢复原启用状态；中间不一致必须导致拒绝。不能恢复旧模块来复用已消费请求。

本轮只准备普通目录中的更新材料，不执行安装。新模块 SHA256、旧模块预期 SHA256、入口不变摘要和策略字段差异以本次候选的更新计划为准；完整新策略 SHA256 必须由 SID1001 根据受保护现值保留其余字段后计算，标准账户不得猜测或请求放宽 ACL。更新后的新进程只读验收须确认代码摘要、策略字段及 Owner/DACL、Get-MaintenanceProductionPolicy 和 r2 目标实际不存在，再进入独立审阅与新鲜冻结。


## 正式 LIVE 最小接线与操作边界（2026-10-31）

R2 的真实部署、36/36 对象、21/21 文件以及 29/7 继承分类验收按已有证据继承。本节不重新验收或修改 R2，也不改变历史 FREEZE_INDEX 异常的 NOT_VERIFIED 状态。正式 LIVE 使用新的 32 位小写十六进制 RunId，TaskId 为 CAUSETRAIL_JOINT_LIVE_<RunId>，目标为 C:\Program Files\MiniCodeJointController\versions\joint-live-<RunId>。旧 TEST_ONLY Run 明确拒绝，离线夹具 Run 也不能用作真实运行。

当前普通源码增加维护策略 v2，只为 FORMAL_WINDOWS_JOINT_V1 接线；策略 v1 仍精确绑定旧 R2 TEST_ONLY，不能借 v2 修改旧 Grant 的用途。正式维护批准的 operation 为 DEPLOY_FROZEN_FORMAL_JOINT_V1；签名封装仍是既有 UTF-8 JSON、RSA/SHA256/PKCS1、CreateNew Grant。maxUses=1、retries=0、roleStarts=0、paidRequests=0 不变。运行费用是单独的 feeGrant 和终端确认，不能从维护批准继承。

### 当前缺少的真实输入

两角色当前均经 createTrialProviders → ProviderRegistry / ExplicitModelRouter → OpenAIResponsesRealAdapter。Supervisor 为 trial-supervisor / gpt-6.1-sol / https://yunbay.xyz/v1/responses；Executor 为 trial-executor / deepseek-v4-pro-0813 / https://www.codex2api.com/v1/responses。此结论来自源码路由，不证明远端协议、模型身份或账单已经独立验证。历史 Ark Chat Completions 路径不在这条正式入口中，也没有自动回退。

现有公开定价元数据和 OFFLINE_TEST_QUOTE_NOT_REAL_PRICING 不能充当正式费用硬上限证据。下一项必要人工工作是 SID1032 核实两家实际端点的非秘密计费来源及服务端强制计费上限；不要提交凭据、私钥或账户环境转储。每角色需要 providerId、model、endpoint、currency、全部计费项覆盖、16000 输入及 4096 输出计费 Token 硬上限、每 Token 上限单价、单请求附加费、sourceReference 和有效期。不能把 32000 wire bytes 当成 Token 上限，也不能把服务端返回 Usage 当成最终账单。

SID1032 按现有 trial-live-consent.ts 的严格 schema 审阅 billing JSON 和 feeGrant；reviewedBy 与 authorityId 必须为 S-1-5-21-4275230604-61085315-700931950-1032。evidenceSha256 是 billing 文件原始字节 SHA256；taskDigest 是 AUTHORIZATION_STATUS.json 中给出的 canonical task 摘要，不能用格式化 task-preview.json 的文件摘要替代。配置及两份 billing 内容进入冻结、维护 payload 和受保护策略的 jointAuthorizationSha256 绑定，不创建另一套签名协议。

每角色仅一次请求，两次串行，零重试，每次模型超时 150000ms；授权总 Token 上限为 40192。每角色最坏费用（nanos）为 16000 × inputPriceNanos + 4096 × outputPriceNanos + requestFeeNanos，两角色之和必须在总授权金额内，并分别在角色限额内。真实单价、币种和数值预算本轮未确定，因此不能执行 LIVE。结算记录标记 SETTLED_USAGE_UPPER_BOUND_NOT_INVOICE；响应模型或 Usage 无效、超期、超限或证据持久化失败立即停止，保留已占用额度和一次性标记。

### 普通输出准备命令（后续输入齐备后）

以下是供人工保存为 .ps1 的顺序模板，不是已经执行的操作卡或授权。长 PowerShell 操作按“记事本保存 → SHA256 与 WinPS5.1 语法核对 → 指定身份 -File 执行”。SOURCE/CANDIDATE/ASSETS 只能在普通输出中；所有命令必须检查非零退出码。不得重用离线夹具、R2 Request、ApprovalId 或 Grant。

先由 SID1038 创建一个新任务预览；这一步只写普通文件，不生成费用授权、JIT 或部署对象：

~~~powershell
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath 'D:\MiniCode\minicode-reproduction\source'
$run = [Guid]::NewGuid().ToString('N')
$runRoot = 'D:\MiniCode\minicode-reproduction\outputs\formal-live-' + $run
$preview = Join-Path $runRoot 'task-preview'
$node = 'D:\MiniCode\minicode-reproduction\outputs\next-safe-recovery-7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6\freeze-r2-sid1038-133bf813146241c5854971e032141596\authorization-request-final\code\node.exe'
if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash.ToLowerInvariant() -cne '35b7c95a379beb606f5798ed83081690df13190077630b234163c6607aa4cc94') { throw 'FIXED_NODE_CHANGED' }
& $node --import tsx scripts/prepare-causetrail-formal-live.ts --task $preview $run
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Get-Content -LiteralPath (Join-Path $preview 'AUTHORIZATION_STATUS.json') -Raw
~~~

成功标记为 FORMAL_TASK_PREVIEW_NOT_AUTHORIZED。SID1032 根据这个新任务审阅费用来源、预算、期限及 feeGrant。费用期限必须覆盖之后的新鲜两小时部署窗口及实际执行；冻结器不延长、重写或再签费用授权，窗口不够即停止。

输入被独立接受后，SID1038 复用已有构建器生成新版本资产，再准备未冻结候选。此处的 build 只为包含本轮修改的新版本；本轮没有执行它，不能直接复制旧 Controller Bundle 冒充修复生效。

~~~powershell
$preview = Read-Host 'New task-preview directory from the previous command'
$identity = Get-Content -LiteralPath (Join-Path $preview 'AUTHORIZATION_STATUS.json') -Raw | ConvertFrom-Json
$runRoot = Split-Path -Parent $preview
$assets = Join-Path $runRoot ('assets-' + [Guid]::NewGuid().ToString('N'))
$candidate = Join-Path $runRoot ('candidate-' + [Guid]::NewGuid().ToString('N'))
$fee = Read-Host 'SID1032 reviewed feeGrant JSON path; not a maintenance Grant'
$supervisorBill = Read-Host 'SID1032 reviewed Supervisor billing JSON path'
$executorBill = Read-Host 'SID1032 reviewed Executor billing JSON path'
& $node --import tsx scripts/build-joint-validator-test-only.ts --formal-assets $assets $identity.versionRoot $node
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $node --import tsx scripts/prepare-causetrail-formal-live.ts --candidate $candidate $identity.runId $assets $fee $supervisorBill $executorBill
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
~~~

成功标记为 FORMAL_CANDIDATE_NOT_FROZEN_NOT_AUTHORIZED。候选包括 13 个程序资产、4 个配置/计费文件、6 个初始文件，共 23 个部署文件、38 个对象，继承分类为 31 个保护、7 个允许继承；ACL 语义未放宽。独立审阅必须核对当前源码、锁定工具、原始输入与新构建产物的关系。CANDIDATE_BUILD_REPORT.json 明确不把摘要自洽当成来源通过。保留的 R2 部署模板、ACL 模板及历史索引只作为固定原始字节输入；历史差异仍不追认 PASS。

### 受保护更新、冻结、签署与部署

需要 SID1001 单独授权一次受保护变更：更新已安装 CauseTrail.Maintenance.psm1，并将 maintenance-policy.json 切换到候选 MAINTENANCE_POLICY_V2_SCOPE.json 的正式范围。后者是 disabled overlay，不是完整策略，不可直接覆盖安装策略。保留现有 hostId、keyId、公钥、approverSid、maintenanceSid、Owner/DACL、state 与 approvals；更新 schema、executionMode、Task/Run、runRoot、target、jointAuthorizationSha256 及模块 codeHashes。完整新策略摘要只能在合并真实现值后确定。

可信入口 invoke-causetrail-maintenance.ps1 不需要修改，其摘要仍应为 c669bfda2435e1d884c81362fe2f0a2f4065f1354683578931e5c8797b166c05。待更新旧模块摘要为 aef7fdab773990e8161403dc375aab0c3c4fdc04bfe19048be18266b6b29cd21；旧策略摘要为 96e93f5a707cca512af1e87c5a196e76eea24d52b3e944307f00486b383b5095。新模块摘要以本轮源文件证据清单及候选 overlay 为准，不能仅人工重钉未知代码。

在不允许派发的维护窗口中执行已审阅的更新，暂禁策略，取得排他访问，更新模块及策略，再读回验证摘要和原权限，最后恢复允许状态。两文件不是原子写入，中间任何不一致必须拒绝；不得终止持锁进程、降低权限要求或清除消费记录。只读验收要确认 v2 新范围、既有可信入口和信任根未变、v1 TEST_ONLY 限制仍保留，以及新目标不存在。受保护更新本轮未执行。

独立来源审阅与受保护更新验收通过后，由普通准备身份以现有冻结器创建全新同级冻结，不能复用任何已发出请求：

~~~powershell
$freeze = Join-Path (Split-Path -Parent $candidate) ('freeze-live-' + [Guid]::NewGuid().ToString('N'))
& 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File 'D:\MiniCode\minicode-reproduction\source\scripts\prepare-causetrail-jit-authorization-artifact.ps1' -FreezeRoot $candidate -CandidateRoot $freeze -ValidityHours 2 -FormalFreeze
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
~~~

SID1032 在已更新的可信模块中使用 Get-CauseTrailMaintenanceReview -FreezeRoot <新冻结> -RequestSha256 <新摘要> -ApprovalId <新32位ID>，独立核对所有绑定及费用范围，再复用前文成功的证书公钥核验、UTF-8 JSON、RSA/SHA256/PKCS1 和 CreateNew 签署流程。维护操作必须为 DEPLOY_FROZEN_FORMAL_JOINT_V1；paidRequests/roleStarts 均为零。未来 Request、ApprovalId、Grant 摘要现在均未生成，不预填旧值。

SID1001 经单独部署授权、目标不存在与时效门禁后，执行本文件前述固定 invoke-causetrail-maintenance.ps1 -FreezeRoot -RequestSha256 契约一次。任何失败保留现场，禁止再次派发；退出零后仍须新目标的内容、Owner/DACL、31/7 继承分类、实际消费状态及 Gate 独立验收。R2 的 36 对象验收不自动证明新版本的 38 对象。

### 一次真实联合运行与最终证据

新部署独立验收完成，并另获角色启动及最多两次真实模型请求授权后，SID1035 在非提升交互终端执行受保护 Node 与 Controller，不传其他参数、不加载测试入口：

~~~powershell
$approvedRun = Read-Host 'Exact new independently approved LIVE RunId'
if ($approvedRun -cnotmatch '^[a-f0-9]{32}$' -or $approvedRun -ceq '7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6') { throw 'FORMAL_NEW_RUN_REQUIRED' }
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne 'S-1-5-21-4275230604-61085315-700931950-1035') { throw 'CONTROLLER_IDENTITY_REQUIRED' }
$target = 'C:\Program Files\MiniCodeJointController\versions\joint-live-' + $approvedRun
& (Join-Path $target 'code\node.exe') (Join-Path $target 'code\src\multi-agent\controller.mjs')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
~~~

Controller 自行验证固定路径、命令行、实际 Token、代码/配置及费用证据，然后要求精确 AUTHORIZE <RunId> <feeGrant canonical SHA256>。用户通过既有本地凭据对话提供 Candidate SID1036 与 Validator SID1034；Controller/Owner 为 SID1035，均要求标准 Token、中完整性，不能由管理员替代。Provider 凭据只在本地 Controller 运行环境设置，不记录、不提交；子进程采用白名单环境，不继承 Provider Key。若真实身份、IPC、Authz 或清理不能证明，停止且不宣称完成。

Supervisor 一次产生计划，Executor 一次产生代码；人工核对 candidate-review-preview.json 后确认精确 Candidate 摘要，Trusted Host 执行获准的文件与命令。Windows Validator 独立校验签名、Task/Run/Attempt/Plan/Candidate 和执行 Evidence，随后各 Checkpoint 要求明确人工决定；Coordinator 仅在受信证据和 Checkpoint 接受后完成。EOF、拒绝、过期、超限、退出或清理异常均不得变为成功或回退 Mock。

成功控制台标记 JOINT_EXECUTION_COMPLETED_PENDING_EXTERNAL_REVIEW 仍需独立核验 target\evidence\joint-controller-<RunId>.jsonl 及其中绑定的 Validator 结果、Checkpoint 记录、Coordinator 状态、两角色原始 Usage/响应摘要/费用账本和进程自然退出/清理证据。核对 target\control\<RunId>\joint-controller-started.json 与 session 下两角色 PHYSICAL_REQUEST_CLAIM，不能仅凭日志中的 TASK_COMPLETED 字样宣布 PASS_LIVE。任意失败保留首因、消费与清理记录，禁止复用运行/请求标记。

本轮证明等级仅 PASS_OFFLINE：45 项契约/费用测试通过；联合链所选 20 项中 14 项首轮通过，其余 6 项因夹具 TEMP 短路径被拒绝，规范化夹具路径后 6/6 通过；最后的两小时窗口说明变更另定向复验 1 项通过。没有执行 Bundle 构建、正式冻结、安装、签名、部署、角色启动或付费请求。远端能力、真实计费保证与新版本 Windows Token/IPC/Validator/Checkpoint/Coordinator 联合结果仍为 NOT_VERIFIED。

