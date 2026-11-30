# Independent Coding Validator V1

## 范围与信任边界

本组件是 `OFFLINE_TEST_ONLY` 的确定性验收控制组件，不调用模型。它复用
`coding-execution-evidence.ts` 的证据所有权、文件判据、验证身份和最终同步文件复核，
不把 Executor 的文本或 JSON 副本作为真实工具证据。不改变 Coding V2 签名域、预算、
租期和 F1 调度检查；没有证据补签、工具重试或自动扩大范围的能力。

当前是与可信 Host 同进程的独立判断组件，不是新的 Windows 服务。该实现仍依赖可信
控制方持有证据 authority、固定验收 policy、Reviewer 公钥、Task/Plan/Handoff 和各步骤
Attempt 绑定及 Host `readState` 能力。这些配置和能力不得提供给 Executor，也不能从其
请求中构造。它不抵抗同进程任意代码执行或可信控制方自身作恶。

## 调用方式

可信控制方在固定计划下创建 `createIndependentCodingValidatorV1(options)`，传入
已签署的授权、Host 请求、独立固定的修改前后哈希、命令及完整文件范围。
文件步骤和测试步骤可有不同的 Step/Attempt，但其共同 Task、Run、Plan、Handoff、
DomainAttempt 和 Approval 必须相同，并分别与可信预期严格匹配。

采用 V1 的受控任务必须在执行工具之前调用产品入口
`createControlledCodingV2Completion({ coordinator, request, checkpointControl, validator })`。
该入口核对真实 Coordinator 的 Domain/Candidate/授权与预算上下文、步骤 Attempt，
以及 Host 尚未执行操作，随后为该 Domain 注册最终完成现时性关卡。重复绑定或执行后
补挂均拒绝。配置只能由可信控制方构造；不从 Executor 接收验收标准、公钥或 Artifact。

按原有 Coordinator 流程执行并审批局部步骤，到 `TASK_FINAL` 后由可信控制方调用
`completion.complete(decisionRef)`。入口从真实 SingleStepResult 的私有归属记录取得证据，
调用 Validator、一次性消费 Acceptance，再直接调用真实
`CheckpointControlDecisionBridge.apply()`；decisionRef 只是已有可信控制记录的引用，
不是新签名、审批状态或扩大预算的能力。返回 `TASK_COMPLETED` 必须实际观察到
Coordinator `completed`、`finalTaskApproved=true` 和 Domain `COMPLETED`。

低层 `validateAndApproveCodingV1()` 现返回 `{ validation, checkpoint, reason, controlResult? }`，
而不是原先单独的 Validator 结论。回调类型固定为 `Promise<CheckpointControlResult>`。
只有真实 API 的 `ok=true`、`CONTROL_DECISION_ACCEPTED`、控制决定接受、Checkpoint
批准且状态 `APPROVED`、验证 `PASS`，并带非空 decisionId 与合法 bindingDigest 才确认批准。
`ok:false`、缺失、未知结构和异常均为 `NOT_CONFIRMED`，不能只按 truthy 判断。
回调尚未返回时完成关卡保持关闭。Acceptance 在回调之前消费，失败不会恢复该资格，
不会补签、重跑工具或重置预算。

审批回调后先复核已消费 Acceptance 的文件、租期和 Host 状态；Coordinator 后续还有异步
授权查询，所以 Domain 在最终同步状态提交前再次复核。该只读现时性检查不重新消费
Acceptance。已采用路径即使直接批准旧 Checkpoint，再调用 Coordinator 或 Domain 完成，
也不能绕过关卡。一次完成尝试失败后 adapter 不再接受重试；并发调用不启动第二次验收。

旧 ControlledWorkflowCoordinator、普通 Checkpoint、Windows IPC 工具执行入口没有全局
强制迁移；未注册此 adapter 的 Domain 仍使用旧验收链，不能声称全系统已强制 V1。
直接调用低层 helper 也不等价于安装 Domain 关卡。Domain、issuer、可信 lookup、固定
policy 和注册/移除关卡的控制能力不得交给 Executor。本组件不防御任意同进程代码执行。

结论分别表示 `EXECUTION_COMPLETED`、`TEST_COMMAND_PASSED`、`VALIDATOR_ACCEPTED`、
`CHECKPOINT_APPROVED`，最终任务完成另由真实 Coordinator 确认，四者不能互相替代。
接受必须同时具备唯一真实 FILE_CHANGE/TEST_COMMAND、合法 Ed25519 签名与请求绑定、
完整快照、固定 Diff/哈希、真实退出码 0、RETURNED、无超时/信号/截断、固定程序参数、
固定 runner 内容身份、未越界预算及当前磁盘状态。工作区文件和目录必须恰好属于固定
fixture 的授权闭包，不支持任意大项目扫描或通用代码语义判定。

默认测试不允许改变任何文件。Windows calculator fixture 的 `executed.txt: 0 -> 1`
只能通过可信配置 `testOutputs` 显式给定前后 SHA-256，且该路径必须已获 Reviewer WRITE
授权；不可由 Executor 动态声明。每个其他文件在测试前后必须保持原快照哈希。

任何失败或证据不足都拒绝验收，且不调用最终审批回调。一次提交失败也消耗本组件的
提交资格，不允许用同一授权反复试探。并发/重复提交及重新创建同 authority 的 Validator
均拒绝；验收对象只能消费一次，消费时重新读取实际文件并复核 Host 状态。

## 快照摘要与时间

V2 工具将实际送入测试进程的 `MINICODE_CODING_FILES` 用 canonical JSON 序列化，
并在可信 TEST_COMMAND 中签发 `inputFileSnapshots`（路径、原始内容及各自 SHA-256）。
Validator 独立重算各输入内容的哈希，对照完整 `filesBefore`，再独立规范化并重算
`fileSnapshotsSha256`。该字段是完整性声明，不再只检查 64 位格式；缺失输入、聚合错误
或单项不一致均拒绝。即使已批准的测试 marker 改变，也能依据真实输入而非猜测最终状态
复核测试前摘要。旧工具证据可省略此新字段，但不能被新 V1 验收为完整证据。

Validator 默认读取真实时间；仅可信控制配置可注入离线测试时钟。初验、消费、异步审批后
及 Domain 最终提交均复核原 Request 的到期时间，不重算 60 秒租期。F1 的命令调度前
租期与已批准 timeout 检查保持不变。本组件没有新增强制终止已启动进程的承诺。

## 重启与独立进程的限制

证据归属和验收回执使用进程私有 WeakMap，不能序列化恢复；重启或 JSON 导入不能恢复
旧证据的可信身份，默认拒绝。没有实现跨进程证据证书、持久化验收账本或 Windows
Validator SID。现有 Windows 已安装 Runtime 不含本组件，本次不会更新它。

同步文件复核不是操作系统写锁，不保证复核后外部写入者永远无法修改文件。部署必须
保留 Executor 对受保护工作区无直接写权限的边界。若采用新 Validator 进程，需要先
明确其只读工作区权限、可信 Host 证据传输与重启拒绝机制，并获得人工授权，不能直接
把 Executor 导出的 JSON 当可信证据传入本 API。

## 离线复现

在源码根目录使用现有依赖，不需要 API Key 或生产 Reviewer 私钥：

```powershell
node --import ./test/coding-v2-network-guard.mjs --import tsx --test test/execution-independent-coding-validator-v1.test.ts test/execution-independent-validator-checkpoint.test.ts test/execution-coding-v2-completion-adapter.test.ts
```

第一组使用临时 Ed25519 密钥、真实临时 TypeScript 文件与真实本地测试进程；负例包括
缺失/冒名证据、非零退出码、错误 Diff/哈希/Task/Attempt/Handoff、快照漂移、未批准
文件、签名与信任根错误、重放以及消费前文件再次变化。部分深层负例使用测试持有的
Host authority 注入错误观察，不代表 Executor 在部署中能取得 issuer。
第二组复用现有 Fixture、Supervisor/Reviewer/Host、Coordinator 与 Checkpoint，证明
接受后可完成、拒绝时保持最终屏障且不追加执行/签名/预算消耗。
第三组直接调用产品 Completion Adapter，覆盖真实最终审批、审批拒绝/升级、异步审批中
及实际完成前文件/租期漂移、直接旧入口绕过、重复绑定和完成重放。
