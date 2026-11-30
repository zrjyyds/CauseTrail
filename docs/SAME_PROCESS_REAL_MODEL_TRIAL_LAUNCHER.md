# Real-Model Trial V1：同进程启动器与逐任务终端授权

阶段 A 完成产品源码接线及 TEST_ONLY 离线验证，不代表真实 GPT、DeepSeek 或 Windows Validator 验收通过。阶段 B 将 CLI 和 Provider.request 双重门禁最小调整为只接受本次冻结任务的终端确认能力；没有该私有对象身份时仍硬停止，不能设置 `LIVE=true` 或传普通 JSON 绕过。

## 固定角色与真实 HTTP 构造

`trial-provider-endpoints.ts` 保存用户确认的非敏感配置，不读取其他程序配置或复制凭据：

|角色|Provider / Model|Base URL|最终 URL|凭据引用|
|---|---|---|---|---|
|Supervisor|trial-supervisor / gpt-6.1-sol|https://yunbay.xyz/v1|https://yunbay.xyz/v1/responses|env:MINICODE_SUPERVISOR_API_KEY|
|Executor|trial-executor / deepseek-v4-pro-0813|https://www.codex2api.com/v1|https://www.codex2api.com/v1/responses|env:MINICODE_EXECUTOR_API_KEY|

复用 runtime Responses Provider → legacy adapter → 现有 HTTP transport，而非另建客户端。两角色当前 base 均含 `/v1`，Responses 组装器追加 `/responses` 而不重复 `/v1`。固定配置容忍 base 尾部一个 `/`，wire URL 必须完全匹配 scheme、host、port、pathname，无 query、fragment、userinfo。实际请求为 POST，禁止跟随 redirect。两个请求 JSON 均使用 `model`、`stream=false` 和 `max_output_tokens`，原始 Usage 使用 `input_tokens`、`output_tokens`、`total_tokens`。Executor 凭据必须独立绑定；本地确认其身份及新的费用风险授权仍是下一次 LIVE 的前置条件。

这些是源码和 Mock transport 捕获的结果，没有连接服务商。两角色均为 `CAPABILITY_UNVERIFIED`：用户提供的域名、模型和协议不能证明远端支持、账户权限、上下文或价格。配置检查只判断凭据变量名称存在，不读取其值，更不证明有效性。

## 同进程能力链

`runSameProcessLiveTrial()` 是受逐任务终端能力保护的真实入口；`runTestOnlySameProcessTrial()` 仅接受明确的 MOCK_PREFLIGHT 根。二者复用私有 `runSession()`：

1. 复核冻结 Task、原文件和测试运行器；校验绑定任务/配置/模型/限额/期限的显式 API 授权对象并取得独占启动 claim。
2. `SupervisorPlanningService.createPlan()` → PlanValidator → `SupervisorHandoffBridge.createCandidate()/admitCandidate()`，此时工具体未获 Host 权限，未生成 Coding V2 签名。
3. `generateTrialCandidate()` 经独立 Executor Provider 生成候选，原 Provider 根签发绑定物理响应的 Provenance。离线响应只能形成 TEST_ONLY 来源。
4. `createApprovedCandidateAuthority().preview()` 提供任务、Plan、Diff、候选 SHA、命令、验收要求、Usage、请求数和工具预算。终端回调只收到冻结的数据，不收到 authority、Approval、Host 或控制记录。
5. 同一 await 调用栈等待人工决定，CLI 要求受信 TTY 中输入准确的 `APPROVE <SHA256>` 或 `REJECT`。自由字符串、错摘要、无结构对象均不能作为审批能力。拒绝不执行工具；等待期间不再次调用模型、不签 Coding V2 授权。
6. 批准后再复核冻结文件及私有原对象审批状态，`prepareTrialCodingSession().apply()` 才创建测试 Host 与临时 Ed25519 TEST_ONLY 密钥，签发原语义的 60 秒授权并执行 Admission。候选哈希、固定路径、命令和预算绑定后一次性消费。
7. `ExecutorSingleStepBridge` 的 Approved Application 分支 → Trusted Host `write_file`/`run_command` → FILE_CHANGE/TEST_COMMAND → `createControlledCodingV2Completion().complete()` → Independent Validator V1 → CheckpointControlDecisionBridge → Coordinator 和 Domain 的最终状态。

两个 STEP_LOCAL 和 TASK_FINAL 均走真实 Coordinator/Checkpoint。只有 Validator 和最终 Checkpoint 成功且最终现时性复核通过才能报告 TASK_COMPLETED。失败不补签、不恢复审批、不加工具/模型预算。普通 Executor 的物理请求证据要求没有改变，本地应用不是新推理请求。

该能力链依赖可信 JavaScript 控制进程、私有 WeakMap 和闭包，不能序列化到 JSON 后恢复，也不抵抗同进程任意代码执行。当前 Reviewer/Host 仍为 OFFLINE_TEST_ONLY，不是生产 Reviewer 或独立 Windows Validator；没有部署新服务。

## 限额与仍然阻断的事项

每角色物理请求最多1、合计2、并发1、0自动重试/修复；每请求总 deadline 30000ms，AbortSignal 下传。消息16000 UTF-8 bytes、wire32000 bytes为请求前硬限；输出请求参数4096并校验响应 Usage。原始 Usage 缺失、不完整或不一致即停止，未取得的 Usage 不记为0。字节数及响应后 Usage 不能证明请求前精确输入 Token 上限。

工具预算独立为2操作、1写、1测试、1执行、0修复；单文件65536 bytes、60000ms；固定 `node check.mjs` timeout5000ms、输出32768 bytes。不得等待人工期间先启动租期。临时 Host 只允许系统临时目录之下的新工作区；离线运行进程可预先将 TEMP/TMP 指向独立 outputs 根，不放宽 Host 规则。

`EXACT_INPUT_TOKEN_BOUND=UNVERIFIED`、`VERIFIED_MONETARY_CAP=NO`、费用 UNKNOWN。两家服务商上下文、协议、目标模型及价格尚无独立证据；响应超时不保证远端不计费。API 风险接受和候选代码批准是两层独立授权。

## CLI 与停止条件

可离线执行 `prepare ABS_ROOT`、`preflight ABS_ROOT`，使用已有严格网络 Guard。prepare 写入专用 `provider-configuration.json` 与冻结 TTLCache starter/可信测试，不提供目标实现。

未来入口形态为：

```powershell
node --import tsx scripts/run-real-model-coding-trial.ts live ABS_ROOT
```

**live 命令必须在真实受信终端逐任务确认，不能以授权 JSON 代替交互。** `confirmLiveTrialInTerminal()` 复核冻结任务和两个非空专用凭据，只在输入准确费用风险确认语句后签发不可序列化能力，绑定配置、Task/Run、限额及30分钟确认有效期。此有效期是API/控制确认，不改变批准后才开始的60秒Coding V2租期。能力只能绑定一个Provider根，每角色物理请求一次、Supervisor在前；错误Task/Run、过期、复制或TEST_ONLY能力均拒绝。默认全局LIVE仍禁用，真实服务能力、精确输入Token和金额未验证的事实不因终端风险确认而改变。正式应用仍须在看到实际候选后单独输入 `APPROVE <SHA256>`；不自动重试或开始第二个任务。

## 失败遥测与证据持久化

`trial-failure-telemetry.ts` 只为本 Trial 记录固定角色身份、允许端点、阶段、时间、物理尝试、HTTP状态、合法Usage与稳定错误类别。物理派发前钩子记录REQUEST_ATTEMPTED，实际transport调用前另记录TRANSPORT_STARTED；两者都不证明REQUEST_DELIVERED，送达状态保持UNKNOWN。响应头返回后立即记录HTTP状态，先于读取body及JSON解析。非2xx响应不读取或保存服务商错误body；2xx仍通过原模型身份、完整原始Usage及协议校验。错误文本、cause、认证头、Cookie、Prompt和堆栈不进入该遥测。

本地30000ms deadline与AbortError/TimeoutError分别记录；deadline标记来自实际定时器，不按耗时猜测。失败后的迟到响应不能覆写终态或把未知Usage补成0。Launcher保留Supervisor失败proposal的安全stage、受限code、是否进入解析/PlanValidator及是否成功，不再仅靠统一PLAN_REJECTED推断失败阶段。普通外层失败码保持兼容。

CLI在交互确认及请求之前独占创建新任务根下的`failure-evidence`，保存绑定摘要和两角色NOT_REQUESTED初态；每个白名单事件同步追加并fsync，最终保存`supervisor-final.json`、`executor-final.json`、`failure-report.json`。未触达Executor时明确保持NOT_REQUESTED和Usage=null。CLI非零退出仍尝试保存报告，持久化失败必须退出非零，不能打印任务成功。目录已存在时拒绝覆盖，旧claim与授权不得复用。本地初态/事件追加/最终多文件写入不是一个跨文件事务，进程被强杀、断电、磁盘满或设备故障时可能只留下部分证据；不能保证所有故障均完整落盘，也不能由超时推断远端不计费。
