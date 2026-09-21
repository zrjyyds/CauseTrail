# Multi Model Agent Refactor Plan

> Design baseline: commit `b6a24a77ec9e8344952d11e71eb95105d20e728d`
> Status: architecture proposal only; no implementation is included in this document.
> Companion audit: `docs/PHASE9_BASELINE_ARCHITECTURE_AUDIT.md`

## 1. 当前问题

### 1.1 不是“缺少功能”，而是存在四条割裂链路

当前仓库同时存在：

1. 默认 CLI 单 Agent：`src/index.ts` -> `runAgentTurn()` -> `ModelAdapter`；
2. real-agent protocol adapters：Anthropic Messages、OpenAI Chat、OpenAI Responses；
3. 实验性 multi-agent：Planner/Mock Executor/Reviewer/Orchestrator/StateStore；
4. live planner 与多套 evaluation/trace。

每条链路都解决了一部分问题，但没有共同的 provider、runtime、state 和 trace contract。直接再添加 `DeepSeekProvider`、`GrokProvider` 或新的 Supervisor 入口，会继续增加平行实现。

### 1.2 Model 层问题

| 问题 | 当前证据 | 影响 |
|---|---|---|
| 抽象过薄 | `ModelAdapter.next(messages)` 仅返回 `AgentStep`，`src/types.ts:92-94` | 无 provider identity/capability/pricing/统一 error metadata |
| 选择硬编码 | `src/index.ts:110-115` 和 `createRealAgentAdapter()` protocol switch | 无 registry、动态选择、fallback、role routing |
| 配置只表达单模型 | `ResolvedRealAgentConfig` 只有一组 baseUrl/key/model | 不能为 Supervisor/Executor 分配不同模型 |
| 主 Agent 与 Planner 两套接口 | `ModelAdapter` vs `PlannerModelAdapter` | transport、usage、trace、budget 逻辑重复 |
| adapter 依赖 ToolRegistry | real adapter 构造参数包含 `tools` | provider transport 与 Agent runtime/tool policy 耦合 |
| 重复实现 | legacy Anthropic 与 real Anthropic 均做 message mapping/retry/usage | 行为可能漂移，维护成本高 |
| 协议等于 provider | config 用 protocol 分支，vendor 没有独立 identity | DeepSeek/Grok 只能作为匿名 OpenAI-compatible endpoint |
| `auto` 不是真协商 | `auto` 固定返回 Anthropic adapter | capability 与 endpoint 不匹配时难诊断 |

### 1.3 Agent/Runtime 问题

- `runAgentTurn()` 是成熟的单回合循环，但没有 `BaseAgent`、任务身份、角色身份和统一 budget manager。
- 默认 CLI 未设置 `maxSteps`，工具循环在产品路径上没有统一硬上限。
- `MultiAgentOrchestrator` 已有状态机，但默认 Planner/Executor 是 mock/scripted；真实 Executor 没有复用 `runAgentTurn()`。
- `parallelizable` 已出现在 plan schema，scheduler 却只选择 `readySteps[0]`。
- Orchestrator、Agent、Provider 的职责尚未明确：未来不能让 Supervisor 自己负责 checkpoint、并发锁和 provider fallback。
- Reviewer 目前是规则检查器。它可保留为第一层，但还没有可选的 model reviewer，也没有 reviewer 的只读工具隔离。

### 1.4 Tool 与权限问题

- `ToolRegistry` 可复用，但没有 role/step scoped view。
- `allowedTools` 当前主要由 plan validator 和执行后的 Reviewer 检查；生产 Executor 必须在调用前阻断不允许的工具。
- Tool 没有统一 capability metadata（读/写/网络/交互/可并行/幂等）。Router 和 Scheduler 因此无法可靠评估风险。
- MCP tools 动态加入同一个 registry；多 Agent 并发时需要共享 client lifecycle，但隔离可见工具和调用预算。

### 1.5 State 与 Trace 问题

- 单 Agent session、multi-agent checkpoint、harness trace、planner trace 是不同 schema。
- 没有统一 `task_id`、`agent_id`、`agent_role`、span/correlation ID。
- Multi-agent state 可以 resume，但无 CAS/version/lease，不适合并发 Executor。
- Provider usage 已能解析，但没有进入统一 summary trace/成本聚合。
- 默认 CLI 不挂载 harness observer，正常运行没有完整 execution trace。
- `MultiAgentRunState.gitCommit?` 只定义未填充，实验 provenance 不完整。

### 1.6 Benchmark 问题

- 已有 mock harness、sandbox、multi-agent、planner-live、agent-live，但 runner/config/result schema 分散。
- multi-agent benchmark 主要测 mock 编排，不测真实 Supervisor-Executor。
- planner 的 `planner-with-mock-executor` 没有真实执行计划。
- live agent 主要以“不抛异常”为 passed，缺目标级 assertions。
- 缺 provider/model/role/router policy 的统一实验矩阵，以及成本、分位延迟、fallback 和 reviewer 指标。

## 2. 目标架构

### 2.1 设计原则

1. **保留 canonical Agent 协议**：`ChatMessage`、`AgentStep`、ToolDefinition 是现有最稳定边界。
2. **Provider 与 protocol 分离**：OpenAI、DeepSeek、Grok 是 provider；OpenAI Chat/Responses 是 protocol/transport。
3. **Agent 与 orchestration 分离**：Agent 决定一次角色行为；Orchestrator 决定谁何时运行、预算、checkpoint 和取消。
4. **状态单一真源**：所有 Agent 通过 `SharedAgentState` 的受控 API 协作，不共享可变 messages 数组。
5. **执行前强制策略**：工具、网络、写入和模型能力都在调用前 gate，Reviewer 不是安全边界。
6. **Trace-first**：每个 route/model/tool/state/review 事件都能用同一 identity chain 关联。
7. **渐进兼容**：先用 shim 保持 `runAgentTurn()` 不变，再迁移 CLI；不进行一次性重写。
8. **实验可复现**：所有 benchmark 固定 code/config/prompt/case/model/capability 版本并保存 dirty state。

### 2.2 目标组件图

```mermaid
flowchart TD
    UI[CLI / TTY / Eval Runner] --> RT[AgentOrchestrator]
    RT --> STATE[SharedAgentStateStore]
    RT --> BUS[Trace/Event Bus]
    RT --> SUP[SupervisorAgent]
    SUP --> PLAN[TaskPlan + Delegations]
    PLAN --> RT
    RT --> EXECS[ExecutorAgent pool]
    EXECS --> SCOPED[ScopedToolRegistry]
    SCOPED --> BUILTIN[Built-in Tools]
    SCOPED --> MCP[MCP Connection Pool]
    SCOPED --> CMD[Host/Docker Executor]
    EXECS --> ART[Artifact Store]
    RT --> REV[ReviewerAgent]
    REV --> VERDICT[Review Verdict]
    VERDICT --> RT

    SUP --> ROUTER[ModelRouter]
    EXECS --> ROUTER
    REV --> ROUTER
    ROUTER --> REG[ProviderRegistry]
    REG --> OAI[OpenAIProvider]
    REG --> DS[DeepSeekProvider]
    REG --> GROK[GrokProvider]
    REG --> ANT[AnthropicProvider]
    OAI --> PROTO[Protocol/Transport Layer]
    DS --> PROTO
    GROK --> PROTO
    ANT --> PROTO

    BUS --> TRACE[Unified Trace Store]
    STATE --> BENCH[Benchmark/Evaluation]
    TRACE --> BENCH
```

### 2.3 推荐目录

```text
src/
  model/
    types.ts
    base-model-provider.ts
    provider-registry.ts
    capabilities.ts
    errors.ts
    compatibility-model-adapter.ts
    providers/
      anthropic-provider.ts
      openai-provider.ts
      deepseek-provider.ts
      grok-provider.ts
      mock-provider.ts
    protocols/
      anthropic-messages.ts
      openai-chat-completions.ts
      openai-responses.ts
      sse.ts
  agent/
    types.ts
    base-agent.ts
    supervisor-agent.ts
    executor-agent.ts
    reviewer-agent.ts
    prompts/
  runtime/
    agent-orchestrator.ts
    execution-context.ts
    budget-manager.ts
    cancellation.ts
    event-bus.ts
  router/
    model-router.ts
    types.ts
    policies/
      capability-policy.ts
      role-policy.ts
      budget-policy.ts
      experiment-policy.ts
  state/
    shared-agent-state.ts
    state-store.ts
    artifact-store.ts
    migrations/
  trace/
    events.ts
    recorder.ts
    sinks/
    redaction.ts
  evaluation/
    benchmark/
      manifest.ts
      matrix-runner.ts
      metrics.ts
      provenance.ts
```

迁移期间，现有 `src/real-agent/`、`src/multi-agent/`、`src/debug/harness-trace.ts` 保留兼容 re-export。目录移动不是第一阶段目标。

### 2.4 目标依赖规则

```text
UI -> Runtime -> Agent -> ModelRouter -> BaseModelProvider -> Protocol Transport
              -> Scoped Tools -> Tool implementations / MCP / CommandExecutor
Runtime -> Shared State
All layers -> Trace Event Bus
Evaluation -> Runtime public API + Trace/State outputs
```

禁止的依赖：

- Provider 不得 import `ToolRegistry`；它只接收序列化后的 tool descriptors。
- Tool 不得选择模型。
- Agent 不得直接写 checkpoint 文件。
- Supervisor 不得直接管理 provider retry/fallback。
- Reviewer 不得修改 Executor workspace 或 canonical result。
- Benchmark 不得复制一套不同的 Agent loop。

## 3. Provider 抽象设计

### 3.1 Canonical 类型

建议在 `src/model/types.ts` 定义以下概念。下面是接口草案，不是实现要求：

```ts
type AgentRole = 'supervisor' | 'executor' | 'reviewer' | 'single'

type ModelCapabilities = {
  toolCalling: boolean
  parallelToolCalls: boolean
  streamingText: boolean
  reasoning: boolean
  structuredOutput: boolean
  systemMessages: boolean
  usageReporting: 'none' | 'final' | 'stream'
  protocols: Array<'anthropic-messages' | 'openai-chat-completions' | 'openai-responses'>
  contextWindow?: number
  maxOutputTokens?: number
}

type ModelRequest = {
  messages: ChatMessage[]
  tools: ModelToolDescriptor[]
  parameters: {
    temperature?: number
    maxOutputTokens?: number
    responseSchema?: unknown
  }
  metadata: {
    runId: string
    taskId: string
    agentId: string
    agentRole: AgentRole
    stepId?: string
    attempt: number
  }
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
}

type ModelResponse = {
  step: AgentStep
  providerId: string
  modelId: string
  protocol: string
  requestId: string
  usage?: ProviderUsage
  latencyMs: number
  finishReason?: string
  retryCount: number
  rawArtifactRef?: string
}
```

关键决策：继续以现有 `AgentStep` 作为 provider 输出的 canonical semantic result。这样 `runAgentTurn()` 的 tool/result/final 逻辑不必立即改写。

### 3.2 `BaseModelProvider`

推荐使用抽象类表达稳定 contract，provider-specific 配置由 factory 创建：

```ts
abstract class BaseModelProvider {
  abstract readonly id: string
  abstract readonly capabilities: ModelCapabilities

  abstract invoke(
    target: ModelTarget,
    request: ModelRequest,
  ): Promise<ModelResponse>

  validateTarget(target: ModelTarget): void
  estimateCost?(usage: ProviderUsage, target: ModelTarget): MoneyAmount
  healthCheck?(): Promise<ProviderHealth>
}
```

`invoke()` 内部负责：协议 payload mapping、认证 header、HTTP/SSE、provider retry、错误归一化、usage 归一化和 response parsing。它不负责：模型选择、Agent retry、Tool 执行、checkpoint 或 task success。

### 3.3 Provider 与 Protocol 的关系

建议采用组合而不是大量继承：

| Provider | 默认 protocol/transport | Provider-specific 职责 |
|---|---|---|
| `AnthropicProvider` | Anthropic Messages | auth header、thinking blocks、cache usage/capabilities |
| `OpenAIProvider` | OpenAI Responses 或 Chat | endpoint/auth、Responses/Chat capability selection |
| `DeepSeekProvider` | OpenAI-compatible Chat | base URL、model catalog、已验证的 tool/stream/usage 差异 |
| `GrokProvider` | OpenAI-compatible Chat/Responses（按实际配置） | base URL、model catalog、capability overrides |
| `MockProvider` | in-process | 确定性测试响应 |

不要简单让 `DeepSeekProvider extends OpenAIProvider` 后继承所有假设。更稳妥的方式是共享 `OpenAICompatibleTransport`，每个 provider 提供显式 endpoint、headers、request quirks、response quirks 和 capability catalog。

### 3.4 Provider Registry

`ProviderRegistry` 负责：

- 按 provider ID 注册/查找 provider；
- 从 config 创建 provider，但不选择模型；
- 校验重复 ID、secret env references、protocol compatibility；
- 暴露可用 target/capabilities/health 的只读 snapshot；
- 生命周期管理和 graceful dispose。

配置建议从当前单模型格式升级为：

```json
{
  "schemaVersion": "2.0",
  "providers": {
    "openai-main": {
      "type": "openai",
      "baseUrlEnv": "MINICODE_OPENAI_BASE_URL",
      "apiKeyEnv": "MINICODE_OPENAI_API_KEY",
      "models": {
        "supervisor": { "model": "...", "protocol": "openai-responses" },
        "executor": { "model": "...", "protocol": "openai-chat-completions" }
      }
    }
  },
  "routingProfiles": {}
}
```

config 文件只保存环境变量名称，不保存 secret value，沿用 planner-live 的做法。

### 3.5 与现有 `ModelAdapter` 的兼容层

第一阶段不删除 `ModelAdapter`，新增 `RoutedModelAdapter implements ModelAdapter`：

```text
runAgentTurn
  -> RoutedModelAdapter.next(messages)
  -> ModelRouter.route(context)
  -> BaseModelProvider.invoke(request)
  -> ModelResponse.step
  -> runAgentTurn
```

这样可以先迁移 provider/trace，而不同时重写 Agent loop。待所有调用方都使用 `ExecutionContext` 后，再决定是否保留 `ModelAdapter` 作为稳定 facade。

### 3.6 错误模型

统一错误至少包含：

- `code`: auth、rate_limit、timeout、invalid_request、unsupported_capability、context_overflow、provider_unavailable、parse_error；
- `retryable`；
- `providerId`、`modelId`、`requestId`、HTTP status；
- `attempt`、`retryAfterMs`；
- safe message 与 redacted raw artifact ref。

Provider retry 只处理同一 target 的传输级失败。跨模型 fallback 由 Router/Runtime 决定并写 trace，防止两层重复重试导致预算失控。

## 4. Supervisor-Executor 设计

### 4.1 `BaseAgent`

```ts
abstract class BaseAgent<TInput, TResult> {
  abstract readonly role: AgentRole
  abstract run(input: TInput, context: AgentExecutionContext): Promise<TResult>
}
```

`AgentExecutionContext` 应包含：identity、Router facade、scoped tools、state reader/writer、artifact store、budget handle、trace emitter、AbortSignal。Agent 不接触全局 store path 或 provider secret。

### 4.2 `SupervisorAgent`

职责：

- 理解 objective/constraints/success criteria；
- 读取 capability snapshot，生成最小 DAG plan；
- 选择可并行步骤、allowed tools 和验收条件；
- 根据 Executor/Reviewer 结果决定 retry、replan、clarify 或 final synthesis；
- 输出结构化 `SupervisorDecision`，不直接推进 state machine。

复用：`LivePlannerAgent`、planner prompt/schema/hash、`parsePlannerOutput()`、`PlanValidator`、`PlannerContextBuilder`。

默认权限：只读 state/artifact metadata、delegate、ask user；不直接拥有写文件、shell、web side-effect 工具。若 Supervisor 确需读取代码，应使用专门只读 discovery tools 并记录预算。

### 4.3 `ExecutorAgent`

职责：

- 接收单个 immutable `StepAssignment`；
- 得到该 step 的 dependency summaries/artifact refs 和 scoped ToolRegistry；
- 使用现有 `runAgentTurn()` 完成 model -> tool -> model 循环；
- 输出 canonical `StepExecutionResult`，包括 assistant response、tool calls、artifacts、usage、trace span 和失败 stage；
- 不读取其他 Executor 的完整 conversation。

建议实现路径：

```text
ProductionExecutorAgent.executeStep
  -> build executor system prompt
  -> create agent-local ChatMessage[]
  -> create ScopedToolRegistry(allowedTools, policy)
  -> RoutedModelAdapter(role=executor, stepId=...)
  -> runAgentTurn(maxSteps from budget)
  -> derive StepExecutionResult from trace + final messages
  -> persist artifact refs and agent-local transcript
```

现有 `MockExecutorAgent` 保留用于 deterministic tests，但不再代表 production Executor。

### 4.4 `ReviewerAgent`

采用两阶段 review：

1. **Deterministic gate**：现有 `RuleBasedReviewer`，检查 status、allowed tools、artifact、success criteria、测试结果和安全策略。
2. **Optional model review**：仅在语义质量无法确定时调用，使用独立模型/route，读取 objective、step、结果摘要、diff/test artifacts，不读取 secret/raw irrelevant context。

Reviewer 输出结构化 verdict：`passed | retry | replan | blocked`、assertions、confidence、failureStage、evidence refs。Model reviewer 不能覆盖 deterministic security failure。

### 4.5 `AgentOrchestrator`

Orchestrator 是唯一负责以下事项的组件：

- 状态迁移合法性；
- 调度 ready steps；
- assignment/lease；
- budget、deadline、cancel；
- checkpoint/resume；
- retry/replan/review；
- final result assembly；
- trace root/span correlation。

现有 `MultiAgentOrchestrator` 是起点，但应把 `planner.createPlan()`、`executor.executeStep()`、`reviewer.review*()` 的直接调用包进统一 Agent execution context，并把文件 store I/O 从具体 orchestrator 中抽象出来。

### 4.6 调度与并发策略

分阶段启用：

- 第一版只串行，确保 production Executor、state 和 trace 正确。
- 第二版允许并行的只读 steps。
- 写入 steps 并行前，必须使用隔离 workspace/snapshot/worktree 和显式 merge/review；不能让多个 Executor 直接写同一 cwd。

并发必需状态：assignment ID、agent ID、lease expiry、base revision、workspace ref、artifact ownership、completion idempotency key。StateStore 用 revision/CAS 防止 lost update。

### 4.7 Tool 隔离

推荐定义：

```ts
type ToolCapabilities = {
  readOnly: boolean
  mutating: boolean
  network: boolean
  interactive: boolean
  parallelSafe: boolean
  idempotent: boolean
}
```

`ScopedToolRegistry.execute()` 的顺序应为：存在性 -> allowedTools -> capability policy -> budget -> permission -> input schema -> execution。每次拒绝也发 trace，并作为 ToolResult 返回模型，以保持当前 Agent loop 语义。

## 5. Model Router 设计

### 5.1 Router 输入

`ModelRouter.route()` 至少接收：

- agent role；
- task/step category（planning、coding、review、summarization、repair）；
- required capabilities（tools、stream、structured output、context size）；
- prompt/context token estimate；
- latency/cost/token budgets；
- data/network policy；
- experiment cohort；
- prior attempts/failures；
- allowed providers/models。

### 5.2 Router 输出

```ts
type RoutingDecision = {
  decisionId: string
  target: ModelTarget
  fallbackTargets: ModelTarget[]
  policyId: string
  policyVersion: string
  reasons: string[]
  requiredCapabilities: Partial<ModelCapabilities>
  estimatedInputTokens: number
  estimatedCost?: MoneyAmount
  experiment?: { id: string; cohort: string }
}
```

Routing decision 必须先持久化/trace，再发送模型请求，保证失败后能解释“为什么选了这个模型”。

### 5.3 决策流程

```mermaid
flowchart LR
    I[RoutingContext] --> H[Hard filters]
    H -->|capability/config/policy/budget| C[Candidate targets]
    C --> S[Deterministic scoring]
    S --> E[Experiment assignment]
    E --> D[RoutingDecision]
    D --> P[Provider invoke]
    P -->|retryable failure| F[Fallback policy]
    F --> D2[New traced decision]
```

Hard filters 必须先于 scoring：缺 tool calling、context 不够、provider 未配置、违反数据策略的 target 不能因低价或低延迟被选中。

### 5.4 初始 role policy

| Role | 初始策略 |
|---|---|
| Supervisor | structured output、强 instruction following、较大 context；temperature 低 |
| Executor | tool calling 稳定、代码能力、足够 context；允许流式文本 |
| Reviewer | 独立 target，默认低温；优先 deterministic review，必要时才调用模型 |
| Summarizer/compactor | 低成本、无需 tools、稳定长上下文 |

策略是 config，不应硬编码具体商业模型名称。具体 target 由部署配置绑定。

### 5.5 Fallback 规则

- 只对可重试 provider/transport/capability 错误 fallback；业务失败不能自动换模型掩盖。
- 每次 fallback 消耗独立预算并创建新的 request/decision span。
- tool call 已执行后，切换模型必须继续使用 canonical message history；若 provider 不支持对应 tool history mapping，则禁止 fallback。
- mutating Tool 不能因模型重试重复执行；Tool Call 需要 idempotency key 和 result lookup。
- auth/invalid request 默认不跨 target 无限 fallback。
- 最大 fallback 数、总 tokens、总 duration 由 Runtime budget manager 控制。

### 5.6 实验路由

Benchmark/canary 使用 `hash(taskId + experimentId)` 做稳定 cohort，而不是随机每次选择。Trace 保存 experiment ID、cohort、candidate set 和 policy version。生产路由与 benchmark 路由共享代码，只更换 policy/config。

## 6. 数据流设计

### 6.1 端到端任务流

```mermaid
sequenceDiagram
    actor User
    participant UI
    participant O as AgentOrchestrator
    participant S as SupervisorAgent
    participant R as ModelRouter
    participant P as BaseModelProvider
    participant E as ExecutorAgent
    participant T as ScopedToolRegistry
    participant V as ReviewerAgent
    participant ST as SharedAgentStateStore
    participant TR as Trace Bus

    User->>UI: objective
    UI->>O: startTask
    O->>ST: create run/task checkpoint
    O->>TR: run_started
    O->>S: plan(context snapshot)
    S->>R: route(role=supervisor)
    R->>TR: routing_decision
    R->>P: invoke canonical request
    P-->>S: TaskPlan response
    S-->>O: validated plan
    O->>ST: checkpoint plan
    loop ready step
        O->>E: StepAssignment + lease
        E->>R: route(role=executor)
        R->>P: invoke
        P-->>E: tool_calls
        E->>T: execute scoped tool
        T-->>E: ToolResult/artifact ref
        E->>P: canonical messages with tool result
        P-->>E: final step response
        E-->>O: StepExecutionResult
        O->>ST: checkpoint result
        O->>V: review evidence
        V-->>O: verdict
        O->>ST: checkpoint verdict/state transition
    end
    O->>S: synthesize final from accepted results
    S-->>O: final response
    O->>TR: run_completed
    O-->>UI: final response + run ID
    UI-->>User: Final
```

### 6.2 `SharedAgentState`

建议 schema：

```ts
type SharedAgentState = {
  schemaVersion: '2.0'
  revision: number
  runId: string
  taskId: string
  objective: string
  status: RunStatus
  plan: TaskPlan
  planHistory: PlanRevisionRef[]
  agents: Record<string, AgentRunState>
  assignments: Record<string, StepAssignmentState>
  stepResults: Record<string, StepExecutionResult>
  reviews: Record<string, ReviewVerdict[]>
  artifacts: ArtifactReference[]
  routingDecisions: RoutingDecisionRef[]
  budgets: BudgetState
  trace: { rootSpanId: string; lastSequence: number }
  provenance: RunProvenance
  createdAt: string
  updatedAt: string
  termination?: TerminationRecord
}
```

消息不直接全部嵌入 shared state。每个 Agent transcript 独立保存，state 只保留 `messageStoreRef`、摘要、token count 和 final result，避免 checkpoint 膨胀和跨 Agent context 泄漏。

### 6.3 Artifact 数据流

- Tool 原始输出、diff、测试日志、模型 raw payload（若允许）写 ArtifactStore。
- State/trace 保存 content hash、size、media type、owner agent/step、redaction status 和路径/URI。
- Supervisor/Reviewer 默认读取摘要；需要原文时通过受控 artifact read API。
- 大 Tool result 复用现有 `tool-result-storage` 思路，但路径必须纳入 run/task/step，而不是进程级随机目录。

### 6.4 Unified Trace

建议统一 envelope：

```ts
type TraceEvent = {
  schema_version: 2
  event_id: string
  sequence: number
  timestamp: string
  run_id: string
  task_id: string
  agent_id?: string
  agent_role?: AgentRole
  plan_id?: string
  step_id?: string
  attempt?: number
  trace_id: string
  span_id: string
  parent_span_id?: string
  event_type: string
  provider_id?: string
  model_id?: string
  request_id?: string
  success?: boolean
  latency_ms?: number
  usage?: ProviderUsage
  error?: NormalizedError
  payload?: Record<string, unknown>
  artifact_refs?: string[]
}
```

最低事件集合：run/task/agent start/end、plan request/accepted/rejected、routing decision、model request/retry/response/failure、tool requested/policy decision/start/result、checkpoint、assignment/lease、review、replan、final、cancel/budget exceeded。

正常 CLI 默认写 summary trace；full/raw payload 必须显式启用并经过 `trace-redaction`。Recorder 失败不改变 Agent 行为，但 state 标记 `traceIncomplete=true`。

### 6.5 Benchmark 数据流

```text
BenchmarkManifest
  -> MatrixExpander(provider x model x role-policy x case x repetition)
  -> Runtime.startTask(same production path)
  -> Shared state + Unified trace + artifacts
  -> Deterministic evaluators
  -> Per-run result
  -> Aggregate metrics / comparison / badcase bundle
```

Benchmark 不应直接调用 provider-specific adapter 或复制 Agent loop；唯一例外是 provider conformance/probe suite。

### 6.6 Benchmark manifest 与输出

Manifest 至少包含：case ID/version、objective、fixtures、allowed tools、success criteria、timeout/budgets、routing profile、models、repetitions、temperature/seed（provider 支持时）、expected security constraints。

输出建议：

```text
benchmark-runs/<benchmarkRunId>/
  manifest.resolved.json
  provenance.json
  summary.json
  summary.md
  results.jsonl
  results.csv
  runs/<taskId>/
    state.json
    trace.jsonl
    assertions.json
    artifacts/
  badcases/<taskId>/
```

`provenance.json` 必须记录 commit、branch、dirty diff hash、Node/OS、config hash、prompt hashes、provider capability snapshot、case versions、开始/结束时间。Secret 只记录 env key presence，不记录值。

### 6.7 指标

**质量/可靠性：** task success、plan validity、step success、review pass、retry/replan recovery、tool selection/argument correctness、artifact correctness、failure stage。

**效率：** input/output/cached tokens、requests、tool calls、wall time、model/tool p50/p95、cost、context compaction、parallel speedup。

**Router：** target selection distribution、capability rejection、fallback rate/success、budget rejection、route regret（离线对照时）。

**安全：** unauthorized tool attempt/execution、workspace escape、secret leakage、network violation、reviewer catch rate。

**Multi-Agent：** delegation accuracy、dependency correctness、context isolation、conflict rate、checkpoint recovery、Supervisor/Reviewer overhead、single-agent delta。

不要继续保留硬编码的成功率；所有聚合必须能追溯到 per-run assertions 或 trace facts。

## 7. 分阶段实施计划

以下阶段按依赖顺序排列。每阶段都应保持默认 CLI 可用，并提供 feature flag/compatibility path。

### R0：冻结基线与契约测试

**目标：** 把当前行为变成可验证基线。

工作：

- 保存本审计 commit、当前 config schemas、AgentStep/ChatMessage/ToolResult contract；
- 为 provider message conversion、termination、tool-result round trip、session resume 补充 golden contract tests；
- 将 scripts/test 纳入独立 type-check config；
- 明确现有 benchmark 中硬编码指标和假通过语义。

退出门槛：当前 mock/harness/multi-agent golden 可重复；无行为变更。

### R1：统一 Identity、Trace 和 Budget

**目标：** 在改 Provider 前建立可观测性。

工作：

- 引入 run/task/agent/step/request/span IDs；
- 新建统一 trace envelope 和 adapter，把现有 AgentLoopObserver、multi-agent、planner events 转入同一 recorder；
- normal CLI 挂载 summary recorder；
- usage/latency/success 进入统一事件；
- 统一 Runtime budget manager，给默认单 Agent 设置明确 maxSteps/deadline。

复用：`HarnessTraceRecorder`、`trace-redaction`、现有 event sites、live planner usage。

退出门槛：同一 CLI turn 能从 user input 追到 route/model/tool/final；trace failure 有显式 incomplete 标记。

### R2：Provider 抽象与兼容 Adapter

**目标：** 建立 `BaseModelProvider`，不改变 `runAgentTurn()`。

工作：

- 抽出 canonical ModelRequest/Response、capabilities、normalized errors；
- 把现有 Anthropic/OpenAI mapping、SSE、retry 迁到 protocol/provider 层；
- 实现 Anthropic/OpenAI/Mock providers；
- 用 `RoutedModelAdapter` 或 `ProviderModelAdapter` 适配现有 `ModelAdapter`；
- 合并/淘汰 legacy Anthropic 重复逻辑；
- provider conformance tests 覆盖 text/tool/usage/error/stream round trip。

退出门槛：现有 real-agent 三种 protocol 的测试行为等价；Agent loop 无 vendor import。

### R3：DeepSeek/Grok 与 Provider Registry

**目标：** 用配置而不是 protocol switch 管理多个 provider/model。

工作：

- provider registry/config schema v2；
- `DeepSeekProvider`、`GrokProvider` 复用 OpenAI-compatible transport并声明差异；
- capability snapshots、health/probe、pricing metadata；
- config migration/compatibility loader 支持旧 real-agent config；
- secret env ref validation。

退出门槛：同一 contract suite 可针对各 provider 的 fake fixture 执行；live probe 是显式命令且有预算。

### R4：Model Router

**目标：** 支持按 role/capability/budget 路由。

工作：

- hard filter + deterministic scoring + policy version；
- role profiles、fallback chain、experiment cohort；
- routing decision trace/state；
- context window/token/cost guard；
- 单 Agent 先通过 router 使用固定 profile，验证兼容性。

退出门槛：给定相同 context/config，routing decision 确定；fallback 不重复 mutating tools；预算可证明生效。

### R5：Production Executor 与 Scoped Tools

**目标：** 用真实 Agent loop 替换 scripted Executor。

工作：

- `BaseAgent`、`AgentExecutionContext`；
- `ExecutorAgent` 包装 `runAgentTurn()`；
- scoped ToolRegistry、capability metadata、pre-execution policy；
- per-agent transcript/artifact refs；
- step result 从统一 trace 派生；
- 先串行执行。

退出门槛：现有 multi-agent scenarios 在 mock provider 下通过，新增真实 Executor harness 验证 tool policy、resume、failure recovery。

### R6：Supervisor、Reviewer 与 Shared State

**目标：** 将实验 orchestrator 升级为产品 runtime。

工作：

- `SupervisorAgent` 复用 live planner/validator；
- deterministic + optional model `ReviewerAgent`；
- `SharedAgentState` v2、migration、revision/CAS、leases；
- Orchestrator 迁移现有 transition/checkpoint/replan；
- CLI feature flag，例如显式 `--multi-agent`，默认仍保持单 Agent；
- session 与 multi-agent run 建立引用关系。

退出门槛：中断后 resume 不重复已提交副作用；Reviewer verdict 有 evidence；CLI 可输出 run ID 并恢复。

### R7：并行执行与 workspace 隔离

**目标：** 安全利用 DAG 并行。

工作：

- ready-step 并行调度、agent leases、cancel；
- 只读步骤先并行；
- 写步骤使用 workspace snapshot/worktree/容器隔离；
- artifact/diff merge 与冲突 review；
- MCP/tool parallel-safety 和 per-agent budgets。

退出门槛：并发结果可重复，无 lost update；冲突不会静默覆盖；失败/取消后资源清理可追踪。

### R8：统一 Benchmark 实验体系

**目标：** 让单 Agent、多 Agent、多模型、Router 使用同一生产路径比较。

工作：

- manifest/matrix runner、provenance、统一 outputs；
- 迁移现有 cases/golden/badcase/replay；
- provider x model x role policy x case x repetition；
- task assertions、trace-derived metrics、成本/分位延迟；
- single-agent baseline vs Supervisor-Executor 对照；
- CI 只跑 deterministic subset，live suite 手工/定时且有硬预算。

退出门槛：任一汇总数字都可回溯到 run/state/trace/assertion；同一 manifest 能做 mock dry-run 和受控 live run。

## 8. 兼容性与迁移策略

### 8.1 保持不动的第一批公共语义

- `ChatMessage` role 和 Tool call/result pairing；
- `AgentStep` 的 assistant/tool_calls 区分；
- `ToolDefinition` 的 name/description/schema/run；
- `runAgentTurn()` 对 progress/final/await_user/compaction 的行为；
- session JSONL 的读取兼容；
- 现有 CLI 默认模式。

### 8.2 需要版本化迁移的内容

- provider config v1 -> v2；
- multi-agent state 1.0 -> shared state 2.0；
- trace schema 1 -> 2；
- benchmark result schemas；
- prompt/schema hashes。

所有 migration 应是单向、纯函数、带 fixture test；旧文件先读后升级写新位置，不原地破坏。

### 8.3 Feature flags

建议至少保留：

- provider layer v2；
- router enabled；
- multi-agent enabled；
- model reviewer enabled；
- parallel executors；
- full/raw trace。

Feature flag 只控制新路径，不改变安全策略。每次实验结果必须记录 flag snapshot。

## 9. 风险与控制

| 风险 | 控制 |
|---|---|
| Provider 重试 + Router fallback 放大成本 | 单一 BudgetManager；每次 attempt/fallback 预扣预算 |
| 多 Executor 重复副作用 | Tool call idempotency key、result cache、checkpoint-before/after、写 workspace 隔离 |
| Reviewer 与 Executor 同模型同偏差 | deterministic gate 优先，独立 route，保存 evidence |
| Context 跨 Agent 泄漏 | agent-local transcripts；只共享摘要/artifact refs；visibility policy |
| MCP 连接/工具越权 | Runtime connection pool + scoped registry + capability gate |
| Trace 泄露 secret | 默认 summary、统一 redaction、raw opt-in、artifact ACL/retention |
| State 并发覆盖 | revision/CAS/lease、幂等 completion、append-only events |
| 一次重构范围过大 | compatibility adapter、阶段门槛、双路径 shadow evaluation |
| Benchmark 指标失真 | trace-derived assertions，禁止硬编码通过率，保存 provenance |
| Provider protocol 差异被“兼容”掩盖 | provider conformance suite + explicit capability/quirk catalog |

## 10. 推荐的首个实施切片

最小、可验证且对后续收益最大的切片是：

1. 定义统一 identity/trace envelope；
2. 将当前 `ModelAdapter` 调用包装为带 provider/model/usage/latency 的 response record；
3. 抽出 `BaseModelProvider` 和 `ProviderRegistry`，先迁移现有 Anthropic/OpenAI/Mock；
4. 用 compatibility adapter 保持 `runAgentTurn()` 和 CLI 行为不变；
5. 用现有 `real-agent.test.ts`、`agent-loop-observer.test.ts`、harness 和 provider probe 做 contract 回归；
6. 在这一切稳定后才引入 Router 和 production Executor。

这个顺序先解决“无法统一观察和比较”的根问题，也避免在 Provider、Agent、State、Router 同时变化时无法定位回归。

## 结论

目标架构不需要抛弃 MiniCode 现有实现。正确的演进中心是：

```text
现有 ModelAdapter / AgentStep
  -> BaseModelProvider + ProviderRegistry
  -> ModelRouter
  -> BaseAgent roles
  -> AgentOrchestrator + SharedAgentState
  -> Unified Trace
  -> Unified Benchmark Matrix
```

现有 `runAgentTurn()` 应成为 Executor 和单 Agent 共用的执行内核；现有 `MultiAgentOrchestrator` 应成为 Runtime 状态机的种子；现有 `ToolRegistry`、MCP、Memory、Skill、session、sandbox 和 evaluation 资产都应通过明确边界复用。首要工作是统一 contracts 和 observability，而不是先增加更多 vendor switch 或再建一套 Agent loop。
