# 获批候选的可信本地应用

此入口解决候选已经生成并经控制方批准后，不应再次伪造模型请求才能提交真实工具操作的问题。它不是新的模型 Provider、Executor 工具或生产 Reviewer 接口。普通 `ExecutorSingleStepBridge` 仍要求非空、具备物理尝试的模型请求证据。

## 控制方调用顺序

1. 使用 `createTrialProviders()`、`SupervisorPlanningService` 和 `generateTrialCandidate()`。控制方持有 Provider root；只将数据提示交给模型。`readTrialCandidateProvenance()` 只接受该 root 原始响应登记的原候选对象。来源包含 Task、Run、Plan、响应摘要、候选哈希、请求 ID 和实际 Provider 返回的 usage。Mock 必须保留 `TEST_ONLY`；LIVE 禁止注入测试 transport，且未经原始成功响应不能登记来源。
2. 可信控制方创建 `createApprovedCandidateAuthority({task, proposal, providers, kind, budget, command})`。调用 `preview(candidate)` 核对原文、Diff、哈希、固定测试和范围，再调用 `review(candidate, {decision, reviewedBy, reviewDigest})`。`PENDING`/`REJECT` 不签发审批能力。`reviewedBy` 只是审计标签，不能认证调用者；权限来自控制方独占的 authority 闭包。
3. 批准后，控制方才创建现有 Coding V2 Host 并使用临时 TEST_ONLY Ed25519 密钥批准其固定 Request；原 Admission、租期、命令 timeout 和 F1 调度检查保持原样。固定候选哈希同时进入 Host 的 `requiredFileSha256` 和可信 `CodingEvidencePolicy.expectedAfterSha256`。
4. 按既有 Handoff Admission 得到真实 Domain 和 `WorkflowExecutionRequest`。调用 `authority.bind(approval, {request, hostRequest, coding, attempts})` 得到一次性 application 能力。绑定核对固定 Task/Run/Plan、文件、测试命令、预算、策略和真实 V2 evidence authority；失败消耗审批，不自动恢复。
5. 构造 `new ExecutorSingleStepBridge(handoffBridge, router, limits, coding, application)` 及真实 `ControlledWorkflowCoordinator`。在执行前调用 `createControlledCodingV2Completion()`。未安装该 Completion gate，本地分支不允许启动任何工具。
6. 通过 Coordinator 逐步执行和审批，最后只调用 `completion.complete(finalDecisionRef)`。复用真实 `CheckpointControlDecisionBridge.apply()`，只有 Validator、最终 Checkpoint 和 Domain 均确认，才得到 `TASK_COMPLETED`。

本地分支仅可执行绑定的 A=`write_file`、B=`run_command`，每步一次，仍经过 ScopedToolRegistry、BudgetManager、Handoff guard 和 Host。它不会创建 AgentRuntime 模型 turn，不调用 Provider，不产生 MODEL_REQUESTED 或虚假 usage。真实工具返回生成 FILE_CHANGE/TEST_COMMAND。`SingleStepEvidence.approvedCandidateApplication` 关联来源、审批、Host Request、Handoff 和 Attempt；它是审计投影，不可作为可导入的授权凭据。

## 失败安全与限制

审批和 application 由私有 WeakMap 记录对象身份。JSON 复制、Executor 自建另一 authority 的审批以及重放均不能使用原控制方的能力。候选字节冻结；审批失败不会签发新授权、扩大预算或重试工具。失败或到期后的历史 receipt 仍可用于诊断，但不能重新执行。

这依赖可信 JavaScript 控制进程不向 Executor 暴露 Provider root、authority、Host、Domain 或 checkpoint 控制能力。任意同进程恶意代码若已能访问这些控制对象，不能声称拥有 OS 级隔离。本轮不改变 Windows IPC/ACL，也不支持进程重启后从 JSON 恢复这些能力；需要人工审批时应保持原可信进程等待，不能将 JSON 重新导入当作审批。

离线测试中的 Provider wire response 与 usage 是明确 TEST_ONLY 替身，不是模型执行证明。真实 Provider 的来源真实性、可用配置和输入 token 硬上限仍需后续明确授权验证。既有 CLI 的真实生成停机条件没有解除；本模块不授权阶段 B。
