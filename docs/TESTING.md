# MiniCode 分层测试与故障定位

本指南帮助开发者回答“失败发生在哪个边界”，而不是把所有失败都归为模型不好。先运行改动所在模块的离线测试，再运行连接相邻边界的集成测试；真实模型与真实工具验证必须另行授权。本指南中的 P0/P1/P2 是测试层次，不是安全 Finding 的严重性等级。

## T2 固定 Host 构建初始化门禁

`scripts/build-t2-trusted-execution.mjs` 是后续 TEST_ONLY Host 的唯一有效构建配方；历史 outputs 中的配方只保留为证据，不再复制修改。它只向普通 outputs 写入文件，不部署、不设置 ACL、不调用 Supervisor。参数为 `--output <全新普通输出目录> --run-id <未消费的32位十六进制标识> --node <已固定摘要的Node绝对路径>`，新 Run 标识只是待批准的装配绑定，不构成真实运行许可。

该配方仅为受影响的 Host ESM bundle 固定 `node20`、`platform=node`、`format=esm` 与 `createRequire(import.meta.url)` banner；其他复制资产不重新打包。构建必须经过完整产物初始化检查，不能仅凭 `node --check`、内建依赖分类或 manifest 摘要宣布启动就绪。

Host 的 stdin/readline 注册被收拢到 `main`，正式产物仍无条件执行末尾的 `await main()`，没有环境变量或 IPC 参数可关闭安全门禁。离线检查通过 TypeScript AST 严格识别并只移除这一个末尾调用；其余 bundle 字节和静态依赖闭包不变，不重新构建精简入口。隔离副本的 `import.meta.url` 位于普通输出镜像，因此只证明模块初始化，不证明 Program Files 下的路径权限或 main 中的 helper 启动。预加载的专用 guard 拒绝子进程、网络、文件写入、stdin 注册和非内建 CommonJS 回退；触发即失败。这是受审查代码的离线门禁，不是任意代码沙箱。

同一完整闭包还需在仅去掉 banner 的负对照中复现原始动态 require 错误。只有正例退出0、无启动输出、无 guard 拒绝，负例重现错误，输入与九项固定资产摘要闭合后，构建才写出 `PASS_OFFLINE_ONLY` 的契约记录。`test/t2-build-contract.test.mjs` 检查隔离边界、构建选项和 guard 失败关闭。候选审批、scope/lease、预算、START、真实 SID、Pipe READY 与 Job 清理仍需另行授权的实际 Windows TEST_ONLY，不属于该离线 PASS。

## 1. 先理解执行链与证明范围

```mermaid
flowchart TD
    A[控制方任务与验收基线] --> B[SupervisorPlanningService / Responses Provider]
    B --> C[严格 Envelope 解析与 PlanValidator]
    C --> D[Candidate / 独立 ReviewDecision]
    D --> E[SupervisorHandoffBridge / Grant / ExecutionDomain]
    E --> F[ExecutorSingleStepBridge / AgentRuntime]
    F --> G[ScopedToolRegistry / FileResourceScope / Budget]
    G --> H[工具观察 / Trace / Ledger]
    H --> I[Checkpoint / DeterministicEvidenceValidator]
    I --> J[等待独立 Checkpoint 决策]
    J --> K[获准后才可创建稳定 Snapshot / 恢复]
```

这是正式模块之间的组合关系，并不表示任意 CLI 都完整走过它们。`SupervisorPlanningService` 通过 `OpenAIResponsesProvider` 请求结构化计划；`Controlled Executor Runner` 的最小试验也可以由控制方确定性创建计划，不能把后者当作已调用 Supervisor LLM。规划通过不等于授权执行，技术验收 PASS 也不等于最终批准。

| 类型 | 实际组件 | 本指南测试所证明的范围 |
| --- | --- | --- |
| 可调用真实 LLM 的实现 | `src/runtime/provider/openai-responses-provider.ts`、`openai-compatible-provider.ts`，以及 `src/real-agent/adapters.ts` | 测试注入 HTTP 响应，仅验证协议、使用量、失败处理与治理集成；不证明远端模型可用 |
| 规划编排 | `src/multi-agent/supervisor-planning-service.ts` | Runtime 请求与严格解析、基线绑定；测试中的模型输出由 Mock 提供 |
| 确定性 TypeScript 控制 | `plan-validator.ts`、`supervisor-handoff-bridge.ts`、`executor-single-step-bridge.ts`，Runtime 的权限、预算、Checkpoint 与恢复组件 | Schema、身份、状态、权限、账本与证据检查，不是另一个 LLM |
| 独立验收程序 | `src/runtime/execution-domain/checkpoint-validation.ts` 的 `DeterministicEvidenceValidator`；`src/real-agent/e2e-acceptance.ts` | 依据可信观察和验收条件判断，不采信 Executor 自报完成，不是 LLM-as-a-Judge |
| 测试替身 | `test/executor-single-step-fixture.ts`、各测试内的内存 Fetch、Review lookup、模拟 TTY | 只用于离线组合；自动模拟批准不构成真实人工批准或独立 Reviewer 部署证明 |
| 尚未证明的部署能力 | 真实 Reviewer 身份与私钥托管、可信命令通道、实际 Provider/代理环境 | 当前审批修复仍待独立复审；不能由离线测试推导真实执行 GO |

本次盘点的 `src/`、`scripts/`、`test/` 中未发现 Python 源文件；这里的 Validator 和诊断逻辑是 TypeScript，不应按名称假定为 Python 程序或多个真实 Agent。

## 2. 已有覆盖表：先复用，后补缺口

下列文件同时有合法路径和针对性的拒绝路径。本次没有发现必须新增业务回归用例的覆盖缺口，因此不重复编写测试。

| 边界与风险 | 已有测试（路径均从仓库根目录开始） | 正常与异常对照 |
| --- | --- | --- |
| Schema、输入 hash、身份与修订 | `test/supervisor-contract-v1.test.ts` | 合法契约；未知字段/枚举、hash 不符、unknown run、stale revision |
| Supervisor 协议与计划验证 | `test/supervisor-planning-service.test.ts` | 合法冻结提案；非法 JSON/Envelope/Plan、工具或资源越权、基线绑定和次数限制 |
| Responses Provider | `test/openai-responses-provider.test.ts` | usage 与身份关联；缺凭据、响应不完整、非法业务 JSON、发送前门禁、有限重试计费 |
| Handoff 与独立授权 | `test/supervisor-handoff-bridge.test.ts` | 有效 Candidate + Review 准入；无批准、撤销、绑定篡改、伪造执行身份 |
| 工具权限与预算 | `test/runtime-permission.test.ts`、`test/runtime-budget.test.ts` | 获准执行与准确结算；deny 优先、目录快照、预算耗尽、并发预留和重放拒绝 |
| 真实路径 scope | `test/file-resource-scope.test.ts` | 精确资源准入与越界拒绝；涉及符号链接的能力需注意平台限制 |
| 组合离线 E2E | `test/executor-single-step-bridge-offline-e2e.test.ts` | Responses 规划→Review→Handoff→Runtime→内存工具→可信内容验证；无审批、取消、错误结果、伪造导出证据 |
| 单步执行细节 | `test/executor-single-step-bridge.test.ts` | 工具和步骤绑定、失败处理；改动 Bridge 时追加运行 |
| Checkpoint 验收 | `test/checkpoint-validation.test.ts` | 技术 PASS 后仍有 barrier；FAIL/INCONCLUSIVE、旧 artifact、Handoff 漂移 |
| 恢复身份与稳定基线 | `test/recovery.test.ts` | 批准后 Snapshot、受限 replacement Handoff；缺稳定基线或安全 replay 身份时拒绝 |
| 持久化恢复与预算事实 | `test/durable-snapshot-budget-trace-recovery.test.ts` | Snapshot 读写和新 store 恢复；损坏、跨组件身份不符、悬空引用、ambiguous dispatch 阻断 |
| 物理发送与重试 | `test/physical-http-retry-budget.test.ts` | 有界发送和结算；预算限制与发送门禁，不能用 logical request 数替代 physical attempt 数 |
| 工作区副作用恢复（按需） | `test/workspace-side-effect-recovery.test.ts`、`test/workflow-writer-gate-crash-recovery.test.ts` | dirty/quarantine、fencing、已知副作用状态；不构成任意副作用 exactly-once |
| 后续受控宿主与 Reviewer（按需） | `test/controlled-executor-runner.test.ts`、`test/trusted-executor-host.test.ts`、`test/independent-review-authority.test.ts` | 终端、一次性许可、取消、签名和撤销；当前工作区包含未提交审批修复，不能引用旧审计自动批准新内容 |
| 历史正式 E2E 的证据格式（按需） | `test/real-provider-e2e-evidence.test.ts` | 离线注入证据及独立验收，包含 Runner PASS 仍被正式验收拒绝的反例；不重用或改写历史真实证据 |

## 3. 运行前：环境、隔离与日志

在 PowerShell 中进入仓库。仅使用已经安装的 Node 与本地依赖，不自动安装或升级。

```powershell
Set-Location -LiteralPath 'D:\MiniCode\minicode-reproduction\source'
git branch --show-current
git rev-parse HEAD
git status --porcelain=v1 --untracked-files=all
node --version
$LogRoot = Join-Path ([IO.Path]::GetTempPath()) ('minicode-tests-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $LogRoot | Out-Null
$NetworkGuard = ([uri](Resolve-Path -LiteralPath 'test/offline-network-guard.mjs').Path).AbsoluteUri
```

`test/run-tests.mjs` 是 `npm test` 的实际入口，会发现所有 `test/*.test.ts` 并给子进程加载 `test/offline-network-guard.mjs`。日常修改先用下方明确文件集合，避免不必要地运行全仓库测试。

仓库 Guard 拒绝非 loopback Fetch/TCP，允许本地 IPC/loopback，发生拒绝时将进程置为失败；它没有单独封锁 DNS API，也不是操作系统沙箱。不要据此宣称“所有网络调用都被隔离”。本指南选用的测试使用内存替身和临时目录。若任务要求连本地 TCP/TLS/HTTP/DNS 都禁止，应另行预加载已经审查的严格 Guard，并先自检；Guard 不可用时停止，不能去掉隔离后继续。

本轮实际使用的严格 Guard 和日志目录见第 8 节。可将 `$NetworkGuard` 指向该已核验文件的 file URI 后复跑下面命令；不要自动下载未知 Guard。测试中的“模拟 Fetch 调用次数”与真实网络请求次数分别统计。

## 4. P0：日常快速离线检查

只改某个模块时，从覆盖表选对应一个文件即可。以下三个文件组成不调用模型的契约、权限与预算快速基线：

```powershell
$P0 = @(
  'test/supervisor-contract-v1.test.ts',
  'test/runtime-permission.test.ts',
  'test/runtime-budget.test.ts'
)
node --import $NetworkGuard --import tsx --test --test-concurrency=2 @P0 *> (Join-Path $LogRoot 'p0.log')
if ($LASTEXITCODE -ne 0) { throw 'P0 failed; inspect p0.log before continuing' }
Get-Content (Join-Path $LogRoot 'p0.log') -Tail 14
```

改动规划时，另选 `test/supervisor-planning-service.test.ts` 验证非法计划拒绝；不要只跑 Schema 测试就声称所有语义绑定通过。模块在测试导入时加载，因此导入失败也会在此暴露；源代码类型检查另用下面的正式脚本：

```powershell
npm run check
if ($LASTEXITCODE -ne 0) { throw 'Source TypeScript failed' }
npm run check:tests
if ($LASTEXITCODE -ne 0) { throw 'Test TypeScript failed' }
```

`check:tests` 的覆盖范围由 `tsconfig.test.json` 的 include 决定，并不包含所有测试文件（例如当前独立 Authority 测试、durable/recovery 测试不在其直接 include 中）。类型检查通过不能替代未纳入文件的专门检查或运行。

## 5. P1：规划、授权、执行与验收的离线组合

改动这些接口或共享身份后运行下列七个文件。它们用 Mock Provider/Review 和内存工具，连接实际正式组件，不调用真实模型。

```powershell
$P1 = @(
  'test/openai-responses-provider.test.ts',
  'test/supervisor-planning-service.test.ts',
  'test/supervisor-handoff-bridge.test.ts',
  'test/executor-single-step-bridge-offline-e2e.test.ts',
  'test/checkpoint-validation.test.ts',
  'test/recovery.test.ts',
  'test/physical-http-retry-budget.test.ts'
)
node --import $NetworkGuard --import tsx --test --test-concurrency=2 @P1 *> (Join-Path $LogRoot 'p1.log')
if ($LASTEXITCODE -ne 0) { throw 'P1 failed; inspect p1.log before continuing' }
Get-Content (Join-Path $LogRoot 'p1.log') -Tail 14
```

涉及落盘、账本恢复或恢复准入，再追加下面的持久化组合。用例只写自己的临时目录，不应指向历史输出或用户业务工作区。

```powershell
node --import $NetworkGuard --import tsx --test --test-concurrency=1 test/durable-snapshot-budget-trace-recovery.test.ts *> (Join-Path $LogRoot 'p1-durable.log')
if ($LASTEXITCODE -ne 0) { throw 'Durable recovery failed; inspect p1-durable.log' }
Get-Content (Join-Path $LogRoot 'p1-durable.log') -Tail 14
```

缩小单个失败时，用 Node 实际支持的名称过滤，选取日志中的完整测试名，避免过滤成零测试后误判通过。例如：

```powershell
node --import $NetworkGuard --import tsx --test --test-name-pattern='joins Responses planning' test/executor-single-step-bridge-offline-e2e.test.ts
```

过滤运行会报告其他场景 skipped；它只用于定位，不可替代完整相关文件通过，也不可计入“全套无跳过”。完整 Runner 含实际 20 秒超时反例，外层调度器应留足时间，不能将调度器取消解释为产品已安全拒绝。

## 6. 根据第一个失败边界定位

| 观察到的结果 | 先检查什么 | 源码/测试入口 |
| --- | --- | --- |
| Supervisor `ok=false` | 先读 `stage`：INPUT/ROUTING/RUNTIME/PARSE/VALIDATION/BINDING，再读 `code`。PARSE 时读 `planParseCause`，区分 JSON、Envelope、TaskPlan；不要输出原 Prompt 来定位 | `src/multi-agent/supervisor-planning-service.ts`；同名测试 |
| `PLAN_SCHEMA_INVALID`、`PLAN_DEPENDENCY_CYCLE` 等 | 结构、循环、重复 step、工具和步骤额度；服务的 strict Envelope 还负责未知字段拒绝，不能假定仅 `PlanValidator` 就覆盖完整 Schema | `src/multi-agent/plan-validator.ts`、`planner-output-parser.ts`；planning-service 测试 |
| `BASELINE_BINDING_MISMATCH`、`RESOURCE_SCOPE_MISMATCH` | 对照控制方的 task/run、revision、canonical digest、允许资源，不自动修补模型计划 | planning-service；`src/integration/supervisor-contract-v1/` |
| `INDEPENDENT_APPROVAL_REQUIRED`、`APPROVAL_UNAVAILABLE_OR_REVOKED`、`APPROVAL_BINDING_MISMATCH` | 计划通过后是否确实取得本次独立批准；Candidate 来源、Review、Grant 是否同一绑定；禁止重用旧批准 | `src/multi-agent/supervisor-handoff-bridge.ts` |
| `STEP_TOOL_NOT_AUTHORIZED`、权限拒绝或 scope 拒绝 | 先区分未知工具和已知工具无权限，再对照工具目录快照和文件 realpath scope。拒绝应发生于副作用之前 | `src/runtime/permission/`、`src/tool.ts`；runtime-permission、file-resource-scope 测试 |
| `BudgetExceeded` 或 `STEP_BUDGET_INSUFFICIENT` | 检查真实系统时间下 Grant 是否有效、remaining、reservation 状态和 deadline。attempt、HTTP 发送、turn、tool 是不同计数 | `src/runtime/budget/budget-manager.ts`、`runtime-budget-adapters.ts`；runtime-budget 测试 |
| Provider 错误或 `STEP_RUNTIME_FAILED` | 查 ProviderError 的分类和对应 Runtime/Trace 事实：鉴权、限流、非法请求、协议不完整、传输错误。Bridge 可能归并错误，不能只凭顶层字符串判断根因 | `src/runtime/provider/provider-errors.ts`、`src/real-agent/adapters.ts`；Responses、physical-http-retry-budget 测试 |
| `STEP_TOOL_FAILED`、`STEP_EVIDENCE_MISSING` | 是否真的执行允许工具、实际返回成功、产生可信观察。模型文字“已完成”不构成工具事实 | `src/multi-agent/executor-single-step-bridge.ts`；offline-e2e 测试 |
| Validator FAIL / INCONCLUSIVE | FAIL 是条件不满足，INCONCLUSIVE 是证据不足或观察失败；检查 criterion、实际内容、artifact/Trace/Ledger 关联。`tool_called` 通过不等于内容正确 | `src/runtime/execution-domain/checkpoint-validation.ts`；checkpoint-validation、offline-e2e 测试 |
| Checkpoint 仍阻塞 | 技术 PASS 后仍需独立控制方决策；不要自动释放 barrier。`supervisorApproval=NOT_PERFORMED`、`checkpointApproved=false` 在该单步组合中是预期状态 | `CheckpointRuntime`（同上文件）、`test/checkpoint-control-decision-bridge.test.ts` |
| `SnapshotRecoveryError` / 恢复不 READY | 检查原 task/run/Handoff、稳定 Snapshot、manifest 引用和预算 dispatch 事实；不要从最新 Trace 猜权威状态 | `src/runtime/execution-domain/recovery.ts`、`src/runtime/durable-state/recovery-components.ts`；recovery、durable 测试 |
| `BUDGET_AMBIGUOUS` / `SNAPSHOT_INVALID` | 保留现场并阻断重放。`TRACE_DEGRADED` 与权威状态损坏不同，按实际 readiness 语义判断 | durable suite 的 RBT18、RBT26、RBT29–35 等用例 |

记录失败时至少保存：测试全名、模块边界、期望与实际、`stage/code`、task/run、plan/Handoff revision/digest、reservation 与 Trace 引用，以及已发生的发送和工具次数。先找首次拒绝，再看后继取消；不要把预算已结算的失败重写为“从未执行”。

`TraceCollector` 在 `src/runtime/trace/trace-collector.ts`，账本入口在 `src/runtime/budget/budget-manager.ts`。`SingleStepResult.evidence` 有 Trace/Reservation 引用，Host 的 `executorHostEvidence` 提供白名单脱敏摘要和状态。不是每个测试都会落盘全部 Trace：断言日志用于定位，只有显式采集并验证的证据才能支撑验收。

日志统一放仓库外 `$LogRoot`。历史 `outputs/` 和已冻结审计目录只读引用，不为重现错误改写它们。不要记录 API Key、Authorization、Reviewer 私钥、Consent 挑战/许可或完整私人 Prompt；不要为了诊断导出环境变量。

## 7. 典型历史故障如何用于回归

| 历史问题 | 本地定位方法与已有回归 | 不能外推的结论 |
| --- | --- | --- |
| Fixture 使用固定 UTC，正式 BudgetManager 根据系统时间拒绝正常任务 | 先确认拒绝在预算准入；`test/controlled-executor-runner.test.ts` 使用每 Fixture 当前时间，保留相对过期反例 | 不能改系统时间、无限延长 Grant 或忽略 BudgetExceeded |
| 获得许可后 HTTP 503，TTY raw/listener 没恢复 | 同文件核对 run Promise settle 后真实模拟终端状态，检查 success/failure/cancel 清理 | 返回 FAILED 不自动证明资源已释放 |
| Review 墙钟过期后回拨可恢复 | 当前 `independent-review-authority.ts` 将显式 `advanceExpiry()` 与纯 `readCurrent()` 分离；Host 使用 `lookupCurrent`，对应 authority/host 测试 | 这部分工作区修复待独立复审，历史全绿不等于 Finding CLOSED；纯读取不是有效性门禁 |
| 同 TTY 跨 Reviewer raw mode 错误、非规范 Base64URL | Authority 测试中共享 TTY 排他租约、64 字节签名重编码验证 | 进程内租约不是跨进程 TTY 互斥；编码规范问题不是 Ed25519 私钥伪造 |
| Phase9.6 证据完整率误算 | 最终 closure rerun 报告保留原 BLOCKED 与 applicability 修复，核对 canonical 数据及分母 | UNSUPPORTED/N/A 不能被计作执行失败；本轮不重跑 benchmark |
| Phase9.7 Runner PASS 而旧正式验收 BLOCKED | `test/real-provider-e2e-evidence.test.ts` 保留独立验收反例；最终 C8 报告保留旧 C7 与新验收区别 | 新运行不能回填旧 Run 的缺失证据；本轮不重跑真实 E2E |

历史正式资料位于 `D:\MiniCode\minicode-reproduction\outputs`：

- `phase-9.6-reliability-evaluation/PHASE9.6_RELIABILITY_EVALUATION_FINAL_AUDIT_AND_CLOSURE_RERUN_REPORT.md`：Provider-free，55/55 恢复、20/20 安全拒绝、5/5 指定 HK05；不是远端 Provider 故障覆盖。
- `phase-9.7-real-provider-e2e/PHASE9.7_REAL_PROVIDER_E2E_FINAL_CLOSURE_REPORT.md`：冻结单 Ark 定向运行 7/7 Formal、7/7 独立审计、25/25 closure；不证明全部 Provider 或任意 Shell 安全。

## 8. 本次实际验证记录

任务 `MINICODE_TESTING_AND_DIAGNOSTICS_V1` 在分支 `study/phase-8-real-agent-e2e`、HEAD `2bf37e24ec25a24e34cabb47dd049f94a9580235` 的现有工作区运行上述集合，保留原有 Host 与 Authority 未提交修复，没有修改生产源码或测试断言。

证据目录：`C:\Users\86155\AppData\Local\Temp\minicode-testing-diagnostics-d1b1096982f048a1a9d151d47cff6a2f`。实际命令与上方文件清单一致，`$NetworkGuard` 使用该目录 `network-guard.mjs` 的 file URI。严格 Guard 自检阻断 TCP、TLS、HTTP、DNS 共 4 次故意探测，预期退出 1；这些是调用前拦截，不是真实连接。正常测试日志无 Guard 拒绝。

| 集合 | 实际结果 | 日志 |
| --- | --- | --- |
| P0 三文件 | 59 PASS，FAIL/CANCELLED/SKIP=0 | `p0.log` |
| P1 七文件 | 277 PASS，FAIL/CANCELLED/SKIP=0 | `p1.log` |
| P1 持久化一文件 | 42 PASS，FAIL/CANCELLED/SKIP=0 | `p1-durable.log` |
| 去重合计 | 11 文件、378 测试通过 | 未累加历史 1,548 等结果 |
| Source / Test TypeScript | 两项退出码均为 0；Test 范围依 tsconfig include | `source-typescript.log`、`test-typescript.log` |

本轮不增加测试，因为上述正常与拒绝路径已覆盖本任务优先风险。未运行全仓库历史审计、真实 kill/模型实验或后续 Authority 整套复审。此记录是开发排错验证，不是对当前全部未提交修复的新独立安全验收。

## 9. P2：仅记录真实验证入口与授权条件

实际 `package.json` 存在 `live-a:production`、`probe:supervisor-executor`、`e2e:real-provider`、`eval:agent-live`、`test:real-kill-restart` 等入口。本轮没有执行。`live-a:production` 是 Supervisor 路径，不能当作 Controlled Executor 的现成启动 CLI。后续宿主是 `createTrustedExecutorHost()`，独立审批来源、终端 Consent 和传输路线仍须按实际配置接入，不可用测试 Fixture 启动生产。

真实验证需新的明确授权，先披露 Provider/Model/endpoint、精确工具资源、凭据读取时机、次数/Token/超时与费用风险，再确认独立 Review、Grant、一次性终端 Consent 和默认拒绝门禁有效。不能复用历史 LIVE-A ACK、旧任务批准或已关闭 Phase 授权。真实文件修改、命令和外部服务可能有副作用，必须限定范围。超时/Abort 不保证远端停止或不计费；当前无货币硬上限，真实 Reviewer 部署和远端环境未验证，真实执行保持 NO_GO。

## 10. 仍不能自动定位或保证的事项

单个顶层失败码可能归并多种底层原因，需要关联 Trace、账本和可信观察，当前没有通用自动根因分析器。离线 Mock 不能判定真实代理、TLS、模型权限、限流或实际模型质量；自由文本语义质量也不能仅凭 Schema 或确定性条件完整判断。恢复只能依据具体 SideEffect/fencing/幂等或拒绝协议，Snapshot 本身不保证任意副作用不会重做。跨进程 Reviewer 撤销、TTY 所有权、强制进程终止后的清理，以及远端完成/计费不确定性，必须按各模块已证明边界单独处理。
