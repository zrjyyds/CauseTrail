# MiniCode 本地证据控制台 V1

本入口是只读展示层，不是任务执行、授权或重新验收入口。保留原 `npm run dev` CLI/TUI；浏览器关闭、刷新或 API 失败都不会调用 Runtime。

## 启动和关闭

已有本轮安装的依赖时，在 PowerShell 7 执行：

```powershell
Set-Location 'D:\MiniCode\minicode-reproduction\source'
npm run web:build
if ($LASTEXITCODE -ne 0) { throw 'WEB_BUILD_FAILED' }
npm run web -- --port 4317 --outputs 'D:\MiniCode\minicode-reproduction\outputs' --windows-controller 'C:\MiniCodeValidatorE2ETest\controller'
```

访问 `http://127.0.0.1:4317`。在启动终端按 `Ctrl+C` 关闭；无需管理员权限，不要为启动控制台提升权限或改 ACL。端口占用会安全停止，不自动换端口或杀进程。

依赖单独锁定在 `web/package-lock.json`，本轮实际用 `npm install --prefix web --offline --ignore-scripts --no-audit --no-fund` 从本机缓存安装，无外部下载。新机器需要先按其网络授权规则安装 `web` 的锁定依赖。Vite 仅用于构建；不暴露 Vite dev/preview 服务。

## 数据和接口

共享视图类型：`src/web/contracts.ts`，不是签名、授权或 receipt 协议。

- `GET /api/tasks`：受控历史目录中的任务列表、缺失提示、schemaVersion。
- `GET /api/tasks/:opaqueId`：任务详情、六阶段观察、诊断、证据白名单投影。
- `GET /api/tasks/:opaqueId/events`：归档阶段事件快照，预留给后续 UI 事件消费；不是 SSE。
- `GET /api/tasks/:opaqueId/evidence/:evidenceId`：单项安全投影，不接受路径参数。
- `GET /api/tasks/:opaqueId/evaluation`：Evaluation V1 同运行分层评估；任务详情同时带只读 `evaluation`，不启动执行或审批。

在任务详情选择“分层评估”，可展开标准、版本、实际观察、评分资格、分子/分母及证据，失败项可切换到已有诊断。PASS/FAIL 仅用于证据充分的单项检查；NOT_SCORABLE、NOT_APPLICABLE、NOT_RUN、BLOCKED 不进入分母。层内计数不是任务成功率，没有综合评分。原 Validator/Checkpoint 判定独立显示，仅投影、不重新验签；真实模型 TEST_ONLY、独立 Windows 离线 TEST_ONLY、离线 SSE 夹具不合并。根因准确率和预检拦截效果缺少独立参考样本时不可评分。评估按读取派生，无持久化评估时间，`evaluatedAt=null`，不伪造历史执行时间。

后端受控发现 `real-model-coding-trial-v1-live-<32hex>/trial/{task,same-process-result}.json` 和 `worker-e2e-<32hex>/execution.json`，以及匹配 Task/Run 的已知进程退出记录。Diagnostic V1还读取 `causetrail-first-streaming-failure-<32hex>/incident-snapshot` 中固定五个机器记录，不读取原始模型正文。Windows Host/Node 详情来自已归档的只读核验摘要及第二次失败分析，**不打开包含签名授权的原始 Windows evidence 快照**。诊断报告路径固定在适配器中；不提供通用报告浏览或磁盘搜索。

每项投影保留 Task/Run、摘要、来源文件逻辑引用和证据等级。缺失字段为 UNKNOWN / NOT_VERIFIED / null；列表中的 PASS 是对应归档链的状态视图，不代表 Web 重新验证签名、独立重新验收或把不同任务合并验收。节点按架构排列，不能由顺序推断因果。Windows 固定夹具的两个模型节点为 NOT_APPLICABLE。

## CauseTrail Diagnostic V1

启动方式不变，选择历史任务后第一屏显示故障摘要，在“故障诊断”标签页展开每条检查及其证据。此功能嵌入原Web，没有新应用或依赖。任务详情增加可选 `diagnostic` 派生视图，`GET /api/tasks/:opaqueId/diagnostics` 返回同一数据；不适用的任务返回404，不触发诊断模型、工具、审批或修复。

共享契约在 `src/web/contracts.ts`。`src/web/diagnostics.ts` 按 `RESPONSES_SSE` / `WINDOWS_VALIDATOR` 选择规则v1，检查身份、实际阶段、相应契约、拒绝边界及归因证据。结果区分PASS、FAIL、NOT_RUN、NOT_APPLICABLE、INSUFFICIENT_EVIDENCE；根因VERIFIED/HYPOTHESIS/NOT_VERIFIED独立表示。前置检查不通过时子分支NOT_RUN，缺字段不冒充失败，另一Provider有自己的结果分支。预检仅比较已保存的配置与事件，不是新的Runtime安全门禁。

Windows路径冲突显示“历史复盘已验证”，明确依据事后归档的源码分析、路径比较及回归；原Worker拒绝reason仍未知，后续独立PASS_WINDOWS_E2E保持TEST_ONLY边界。Supervisor真实SSE案例结束于INSUFFICIENT_EVIDENCE，不从delta恢复output、不确认上游或Parser责任；Executor的独立兼容性PASS保留。显示的历史修复/验收不是本轮重跑，也不把原失败任务改成成功。

专业视图只暴露允许的错误码、时间、Task/Run/Request、来源行和安全字段，不暴露模型文本。日志沿用2MiB读取限制，单个SSE案例日志最多4096行。首次快照、后续诊断、修复回归、最终验收分开；未进行AI或Shadow Diagnosis，事后报告不能用作未来盲测输入。

`test/web-diagnostics.test.ts` 是本机真实归档验收及临时副本故障注入测试，依赖本机既有两份归档和Windows只读目录；不把它描述成无需历史资料的通用CI测试。通用Web安全回归仍为 `test/web-console.test.ts`。未覆盖未来故障的泛化诊断、复杂语义推理或跨进程持久事件订阅。

## 安全和限制

只监听 127.0.0.1；严格 Host/Origin/Fetch Metadata，拒绝非 GET、查询参数、路径穿越、未知 ID；无 CORS。前端仅 React 文本插值，无原始 HTML/Markdown 执行。固定静态资源映射、CSP、no-store、nosniff、资源长度限制和路径链接检查；单证据最大 2 MiB，目录枚举最多 1024 条，目录符号链接不跟随。缓存 5 秒并合并并发读取，文件读取使用异步 API，不读无限日志。

不输出密钥、签名材料、完整 IPC Payload、原始 stdout/stderr 或候选源码。不读取生产凭据，不提供执行/审批/恢复接口；浏览器没有 Reviewer/Checkpoint 能力。本机恶意进程仍可直接查询只读投影，Host/Origin 不是客户端强身份认证；本版本不应开放公网或被宣称为多用户生产服务。

列表每 10 秒轮询；历史详情通过选择任务或手动刷新读取。Streaming V1 增加可选的进程内 `LiveProgress` 展示适配：可信调用方通过 Responses Provider 的 `onProgress` 写入同一套 Task/Run/Role/Provider/Request 关联事件，HTTP 只提供只读订阅，不启动任务。普通 `npm run web` 仍只展示历史，不能连接另一个 CLI 进程的内存。

## Streaming V1 离线纵向演示

在 PowerShell 7 中执行以下完整命令。无需模型密钥、管理员或 Windows 测试账户密码；只会向进程内启动的 127.0.0.1 HTTP/SSE 夹具发送请求：

```powershell
Set-Location -LiteralPath 'D:\MiniCode\minicode-reproduction\source'
npm run web:build
if ($LASTEXITCODE -ne 0) { throw 'WEB_BUILD_FAILED' }
npm run streaming:demo -- 4317
```

打开终端打印的 `http://127.0.0.1:4317/#<本轮opaqueId>`。同一终端同时显示带角色和 Request ID 的增量；按 Ctrl+C 停止。每次启动仅执行一次新 Task/Run，刷新、重连、关闭浏览器均不重新请求模型。输出目录为仓库外新的 `outputs/minicode-offline-stream-<GUID>`，含安全展示事件与结果。演示仅到 PlanValidator 和 Candidate Provenance；夹具候选不是 TTL 功能验收，不执行工具、审批、Checkpoint 或 Coordinator，最终保持 WAITING_HUMAN_APPROVAL。

新增 `GET /api/tasks/:opaqueId/live` 有限展示快照及 `GET /api/tasks/:opaqueId/subscribe` 只读 SSE。每个活跃 Task/Run 最多128条展示事件、每条文本2048字符，最多16任务、每任务16订阅者；慢订阅者仅暂缓该客户端发送，5秒仍阻塞则关闭，不反向暂停或取消 Provider。页面重连先清空旧预览再回放有限缓存，丢弃明确标记，不伪造完整持久化日志。Host/Origin/CSP、路径限制和只读边界继续生效。展示连接状态与任务状态分离。

Responses 必须显式配置 `options.stream=true`、模型能力 `stream=true`、重试0；默认非流式行为保留。最终 Response 仍走原来的文本/Schema、PlanValidator、Candidate Provenance 和人工批准门禁，delta 不成为可信结果。完整请求期限包含连接、整个流和 EOF，Trial 仍为150000ms、每角色1次、总2次、并发1；心跳不续期。最终 ID/Model/Usage、按 output/content 索引的 delta 一致性、重复/矛盾终态均检查。只接收文本输出预览，不发送 reasoning、完整 SSE Payload、Headers 或原始错误体。

预览按输出项/内容分片分别缓存并标记索引，再按行过滤当前凭据原文及常见秘密/授权标记，去除终端控制字符；2048字符以上的无换行片段会被丢弃，未结束的短行可能等到最终响应才显示。最终事件记录RESPONSE_AND_DELTA_PARTS_VALIDATED，表示已观察分片与最终对应分片一致，不表示交错到达的展示顺序等于权威数组顺序。字符计数仍可逐块展示；这不是逐 token 无损转录或生产级任意秘密识别器。可信全文始终来自完整终态而非预览拼接。

现有 `bin/minicode` / `src/index.ts` / `src/tty-app.ts` 未替换。Responses Adapter 复用 `onTextDelta`，TUI transcript 的替换/不重复行为已离线验证；本轮角色化 CLI 是上述演示入口，旧 TUI 尚无 Supervisor/Executor 双角色事件面板，未做人工交互 TTY 验收。真实 Yunbay/codex2api SSE 与真实双模型联合 Windows E2E 仍 NOT_VERIFIED；旧 LIVE 启动器默认不变，不复用旧一次性授权。

定向验证：`npm run web:test`、`npm run web:check`、`npm run check`，不需要模型或 Windows 测试账户密码。
