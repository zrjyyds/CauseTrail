# Real-Model Trial V1：双 Provider 离线准备

本入口只做阶段 A。`prepare` 在新目录冻结 TTLCache 任务、测试与双角色配置模板，`preflight` 只读检查。`generate` 及 `createTrialProviders()` 的 LIVE request 分支均保持硬停止，不能靠设置环境变量或提供任意授权 JSON 启用。没有发送能力探测请求。

```powershell
node --import ./test/coding-v2-network-guard.mjs --import tsx scripts/run-real-model-coding-trial.ts prepare D:\MiniCode\minicode-reproduction\outputs\NEW_UNIQUE_TRIAL
node --import ./test/coding-v2-network-guard.mjs --import tsx scripts/run-real-model-coding-trial.ts preflight D:\MiniCode\minicode-reproduction\outputs\NEW_UNIQUE_TRIAL
```

生成的 `provider-template.json` 只有变量名和预算，不存凭据。配置必须由用户在 MiniCode 的启动环境中独立提供；不会读 Codex/CCSwitch、`.env` 或其他全局工具的密钥配置。凭据预检只检查变量名存在，不能证明其值非空、有效或有模型权限。真实请求阶段才可由现有 Provider 的延迟 resolver 读取凭据；本轮没有执行该阶段。

Supervisor 使用 `trial-supervisor` / `gpt-6.1-sol`，现有 `OpenAIResponsesProvider`，要求 `MINICODE_SUPERVISOR_BASE_URL` 的路径为 `/v1`，协议字段 `MINICODE_SUPERVISOR_PROTOCOL=openai-responses`。允许目标 `MINICODE_SUPERVISOR_ALLOWED_ENDPOINT` 必须精确等于 BASE_URL 去尾斜线后加 `/responses`。

Executor 使用 `trial-executor` / `deepseek-v4-1-flash-260910`，只有用户确认实际服务商支持 Chat Completions 时才能选用现有 `OpenAICompatibleProvider`，配置 `MINICODE_EXECUTOR_PROTOCOL=openai-chat-completions`。当前适配器要求根 BASE_URL，允许目标等于去尾斜线后的 BASE_URL 加 `/v1/chat/completions`。这不是该模型已支持此接口的结论；若真实服务商协议不同，保持阻断，不猜测其他地址、不复制 Supervisor 配置。

每个角色还需要相应 `MINICODE_<ROLE>_MODEL` 和 `MINICODE_<ROLE>_CAPABILITY_EVIDENCE`（非敏感的服务商能力说明来源），以及凭据引用 `env:MINICODE_<ROLE>_API_KEY`。说明来源字段存在不等于能力已核实；预检不回显 URL、来源原文或凭据值。

预算由现有 Trial Provider 包装器和真实 Provider 实现共同约束：每角色逻辑请求 1 次、物理派发 1 次、全局并发 1、合计最多 2 次、重试和修复 0 次。持久 claim 回调在物理派发前运行。消息限制为 UTF-8 16000 字节、wire 32000 字节、输出参数 4096 tokens。30 秒总 deadline 覆盖连接与响应，并将 AbortSignal 传到传输；不宣称存在单独配置的连接计时器。

原始成功响应必须包含各协议完整、整数、非负且相加一致的 input/output/total usage；试运行边界拒绝依赖旧适配器补零或补算的 usage。未取得合格 usage 时 `reportedUsage` 为 null，不能将累计器的初始 0 写成已核实账单。LIVE 响应还要求明确匹配的 model 字段，但该分支尚未启用或在线验证。

没有匹配目标模型且经核实的输入 tokenizer，因此字节限制不是精确输入 token 限制。服务商模型能力、价格和准确金额硬上限均未核实，`LIVE_READY=BLOCKED`。阶段 B 的候选审批与正式应用必须保留原 JS 对象能力，使用 Approved Candidate Application 和 `createControlledCodingV2Completion()`；不能把落盘 JSON 读回后当成可信来源/批准。

后续先补齐非敏感服务商字段和输入预算依据，再由用户确认服务商、两个模型、两次请求、token 与费用不确定性。阶段 B 启动形状是 `generate ABSOLUTE_TRIAL_ROOT APPROVAL_JSON`，但当前准确行为仍是拒绝；本文件不授权解除任何硬停止。Windows Validator E2E 与 OS 级 Validator 隔离继续待验证。
