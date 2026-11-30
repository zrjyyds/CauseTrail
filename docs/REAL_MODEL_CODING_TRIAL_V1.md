# Real-Model Coding Trial V1：阶段 A

当前状态为 **BLOCKED**，不是 LIVE_READY，也不是模型开发成功。阶段 A 只允许显式注入的内存 HTTP 替身和严格网络 Guard，不允许模型网络请求。`scripts/run-real-model-coding-trial.ts` 的 `generate` 入口有不可由环境变量解除的停止条件；不能通过设置标志将当前版本当成已完成的真实开发启动器。

## 已有接线与边界

`real-model-coding-trial-v1.ts` 当前复用 Responses Provider、Registry、ExplicitModelRouter、AgentRuntime、SupervisorPlanningService 和原有 PlanValidator。Supervisor 保持 `gpt-6.1-sol`；Executor 按用户确认改为 codex2api Responses 的 `deepseek-v4-pro-0813`，最终端点为 `https://www.codex2api.com/v1/responses`。两者分别使用专用 `MINICODE_SUPERVISOR_API_KEY` 和 `MINICODE_EXECUTOR_API_KEY`，不回退或复制历史凭据。构造器不探测服务商能力。Executor 使用显式 `EXECUTOR_TEXT_ONLY` 绑定；只有严格校验后的 Responses `completed` 才映射到候选所需的完成语义，原始诊断仍保留 `completed`。接线完成不代表 Executor 已真实调用成功。

生成候选时只向 Executor 提供功能需求、初始源码、已批准形状的 Plan 和单文件范围，不提供验收运行器或参考实现。候选仅为数据，不执行模型工具调用。候选审批绑定 Task、Plan、候选原始字节和摘要；审批能力属于可信控制方，不能暴露给 Executor。它不是独立 Reviewer 服务或 OS 身份认证机制。正式签名和租期不得在人工审核前启动。

请求包装器限制每角色一次、总共两次、串行、零重试，限制消息 UTF-8 字节数和输出 token 参数，复核响应 usage。失败不会生成虚假 usage。完整 wire body 另有大小限制。字节上限和事后 usage 核验**不等同于指定服务商 tokenizer 的准确输入 token 硬上限或金额硬上限**；价格和 tokenizer 能力需要另行确认。失败、用尽和持久化 claim 拒绝不应重试；claim 的磁盘保护仍属于可信启动器，当前没有 OS 级新隔离。

## 已确认的接入阻断

`ExecutorSingleStepBridge` 的步骤完整性判断要求每个步骤请求有非空 `physical_attempts`。真实模型先生成草稿、人工审查后本地应用候选的流程不应重新调用模型；本地应用器也不能伪造模型物理请求、usage 或复用另一身份下的模型遥测。离线试验观察到文件写入成功后被拒为 `STEP_EVIDENCE_INCOMPLETE`。当前没有交付这种本地批准应用器到该 Bridge 的完整可信证据接线，不能宣称真实 GPT Plan 已贯穿 Handoff 到 Completion。

后续最小工作是分析并明确复用现有工具事实/本地执行证据的受控入口，使批准候选的应用不依赖虚假的模型请求。不得简单删除完整性检查、增加模型调用预算或将 Mock 遥测伪称真实请求。修复前禁止进入阶段 B。

离线测试中的正向 Completion 测试复用 `coding-e2e-fixture.ts` 的**另一份固定 Plan**，经真实 Host、文件和命令执行、Validator、Checkpoint、Coordinator 完成。此测试证明这些组件仍可工作，但不证明新模型 Plan 到最终提交已经完整接线。该 Mock 的脚本遥测不是模型计费证据。

## 复现

```powershell
Set-Location 'D:\MiniCode\minicode-reproduction\source'
node --import ./test/coding-v2-network-guard.mjs --import tsx --test test/execution-real-model-coding-trial.test.ts
```

为全新唯一的仓库外证据目录准备 TTLCache 初始工程和冻结验收规格：

```powershell
node --import ./test/coding-v2-network-guard.mjs --import tsx scripts/run-real-model-coding-trial.ts prepare 'D:\MiniCode\minicode-reproduction\outputs\real-model-coding-trial-v1-preflight-NEW-GUID'
```

该命令不发请求，不生成参考答案，不修改 Windows 受保护目录。已有目录中的准备 claim 存在时停止，不覆盖文件。阶段 B 的端到端启动方式尚未交付；必须先解决上述接入阻断和专用配置缺失，再由用户确认服务商、目标模型、两次请求/token 限制、未知费用风险和候选审批方式。
