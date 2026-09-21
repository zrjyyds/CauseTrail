# Phase 9 Runtime Foundation Design Specification

> 状态：Design Review / Not Implemented
> 基线：b6a24a77ec9e8344952d11e71eb95105d20e728d
> 日期：2026-09-20
> 范围：Agent Identity、Agent Context、统一 Trace、Budget、Scoped Tool Registry 与兼容型 Agent Runtime 基础
> 非目标：本阶段不修改源码、配置或依赖，不替换 runAgentTurn()，不接入真实多模型请求，不启用默认 Multi-Agent CLI

本规范延续 docs/PHASE9_BASELINE_ARCHITECTURE_AUDIT.md、docs/PHASE9_MULTI_MODEL_REFACTOR_PLAN.md 和 docs/PHASE9_MULTI_MODEL_RUNTIME_DESIGN_REVIEW.md 已确认的结论，并以当前 commit 的源码再次核对身份、Trace、Budget、Tool 和 Runtime 边界。

## 1. Motivation

Phase 8 已经通过真实 Agent E2E 验证当前单 Agent 链路：模型能够产生 Tool Call，Tool Result 能回到模型，文件读写、Host Shell、Session 和 MCP 均已贯通。Phase 9 的问题因此不是重新实现 Agent Loop，而是给已经工作的 Loop 增加一组稳定的运行时边界，使它可以被不同角色、模型和编排模式安全复用。

本规范的目标是定义四个先于 Supervisor–Executor 上线的基础契约：

1. 一次运行中的 session、task、run、agent 和 attempt 有明确且不冲突的身份语义。
2. 模型、工具、编排器产生的事件进入同一条可关联、可脱敏、可恢复的 Trace。
3. Token、Cost、Turns、Tool Calls 和 Timeout 由同一个根预算约束，重试和路由回退不能重置预算。
4. 模型只能看到并执行所属角色被授权的工具；用户审批不能反向提升角色权限。

兼容性是硬约束：

- src/agent-loop.ts:117-715 的 runAgentTurn() 继续作为经过 Phase 8 验证的单 Agent 执行内核。
- src/index.ts:303-312 与 src/tty-app.ts:1494-1709 的默认单 Agent 调用路径在 Foundation 阶段保持行为不变。
- src/types.ts:92-94 的 ModelAdapter 和现有 Provider adapters 不因身份、Trace 或预算设计而被迫改写。
- 当前 session JSONL、Harness trace、Multi-Agent checkpoint 必须可继续读取。
- 用户给定的 415/415 测试结果是后续实施的回归基线；本设计阶段不执行测试。

## 2. Current Limitations

### 2.1 当前运行结构

~~~text
CLI / TTY / Evaluation
        |
        | model + tools + messages + cwd + permissions + callbacks
        v
runAgentTurn()
        |
        +-- context check / compact
        +-- ModelAdapter.next()
        +-- ToolRegistry.execute()
        +-- append tool_result
        +-- continue or final

MultiAgentOrchestrator 目前是独立实验路径：
Planner interface -> Mock/Scripted Executor -> Deterministic Reviewer
~~~

runAgentTurn() 的参数是一个松散依赖集合，见 src/agent-loop.ts:117-137；它没有 run/task/agent identity，也没有统一 runtime context。ToolContext 只有 cwd、permissions、observer 和 turnIndex，见 src/tool.ts:7-12。当前能够运行，但无法可靠回答“哪个 Agent、为哪个任务、使用哪个实际模型、在哪次重试中产生了这个工具副作用”。

### 2.2 限制与真实代码依据

| 领域 | 当前事实 | Foundation 缺口 |
|---|---|---|
| Agent identity | ChatMessage.role 是模型协议角色，不是运行时 Agent 角色，见 src/types.ts:23-55；PlannerAgent、ExecutorAgent、DeterministicReviewer 仅由不同接口隐式表达角色，见 src/multi-agent/types.ts:170-210 | 没有 AgentRole、agent_id、稳定模型绑定、能力和策略身份 |
| Session | SessionEvent 保存 sessionId、uuid、parentUuid、cwd，见 src/session.ts:22-47、82-103；按 sessionId.jsonl 保存并从消息恢复，见 src/session.ts:53-59、218-250、368-403 | session 是会话持久化容器，不等于 task/run；没有统一关联 |
| Run / Task | Harness 自建 run_id，见 src/debug/harness-trace.ts:68-85、204-248；Multi-Agent 另建 runId，见 src/multi-agent/orchestrator.ts:139-166；默认 CLI 无 run ID | 多套 run 无共同来源；核心中的 taskId 是后台 shell task，不是用户任务 |
| Trace | Harness、Planner、Multi-Agent 各有一种事件类型 | 字段、状态、序号、脱敏和持久化约定不统一 |
| Budget | runAgentTurn() 只有可选 maxSteps；Multi-Agent 和 Live Planner 各自计数 | 没有根预算、Cost、统一 Timeout，也无法看见 Provider 内部 retry |
| Tools | 默认 registry 同时含读、写、shell、web；MCP 动态加入，见 src/tools/index.ts:42-80 | ToolDefinition 没有 role/capability metadata；无 Agent scope |
| Permissions | PermissionManager 管 path、command、edit 用户审批，见 src/permissions.ts:156-495 | 它不是角色授权；cwd 内路径可直接放行，不能隔离 Supervisor |
| Runtime | CLI/TTY 直接调用 runAgentTurn()；MultiAgentOrchestrator 是旁路实验 | 缺少负责身份、预算、Trace、路由会话和取消的组合层 |

需要特别区分当前同名概念：

- src/tool.ts:14-21 与 src/background-tasks.ts 中的 taskId 是后台命令任务 ID。
- Multi-Agent 的 objective、planId、stepId 描述计划，但 src/multi-agent/types.ts:119-137 的 MultiAgentRunState 没有统一 taskId。
- src/agent-loop.ts 中的 turn_index 每次模型/工具内部迭代都会增加，不能直接当作“一个用户回合”的 ID。

## 3. Agent Identity Design

### 3.1 当前是否已有 Agent identity

没有。当前只有三个相邻但不能替代 Agent identity 的概念：

1. ChatMessage.role：Provider 协议消息角色。
2. SessionEvent.sessionId：对话转录和恢复键。
3. PlannerAgent / ExecutorAgent / DeterministicReviewer：实验接口名，没有共享身份对象。

因此不能从现有字段推导可靠的 agent_id、agent_role 或该 Agent 的权限与预算策略。

### 3.2 ID 语义

| ID | 语义 | 生命周期 | Retry / Resume 规则 |
|---|---|---|---|
| session_id | 可跨多个用户目标的对话与消息持久化容器 | CLI/TTY 会话 | resume 保持；新会话新建 |
| task_id | 一个逻辑用户目标或一个 benchmark case | 从接收目标到最终结果 | replan、agent retry 保持；若显式重跑同一 case，可另有 case_id |
| run_id | task 的一次具体 Runtime 执行，所有角色共享 | 一次启动至完成/失败/取消 | checkpoint resume 保持；从头 rerun 新建 |
| agent_id | run 内一个 Agent 角色实例 | 一个角色实例/assignment 生命周期 | 同一实例重试保持，attempt 增加；新实例新建 |
| turn_id | 一个用户输入触发的外层回合 | 单次用户提交 | 内部模型迭代不得改变 |
| step_id | 计划步骤或 Agent assignment | 一项计划工作 | replan 产生新 step 或显式 version |
| request_id | 一次逻辑模型请求 | Router 发起至成功/最终失败 | Provider physical attempt 使用 attempt 区分 |
| tool_call_id | 模型给出的工具调用关联 ID | 一次工具调用 | 保留模型 ID；缺失时 Runtime 补发 invocation_id |

禁止把 session_id 改名为 run_id，也禁止复用后台 shell taskId 作为 runtime task_id。旧 Multi-Agent checkpoint 若未来需要升级，可以在迁移器中确定性回填 task_id，但不能在新写入格式里继续混用语义。

### 3.3 AgentRole 与 AgentIdentity

建议将规范性类型放在未来的 src/runtime/identity.ts。内存 API 使用 TypeScript camelCase；Trace/落盘格式由 serializer 映射为 snake_case。对象创建后应不可变。

~~~ts
const AgentRole = {
  SINGLE: 'single',
  SUPERVISOR: 'supervisor',
  EXECUTOR: 'executor',
  REVIEWER: 'reviewer',
} as const

type AgentRole = typeof AgentRole[keyof typeof AgentRole]

type AgentCapability =
  | 'plan'
  | 'delegate'
  | 'workspace.read'
  | 'workspace.write'
  | 'command.execute'
  | 'network.access'
  | 'review'
  | 'state.commit'

type AgentIdentity = Readonly<{
  agentId: string
  role: AgentRole
  model: Readonly<{
    routingProfile: string
    preferredTargetId?: string
  }>
  capabilities: readonly AgentCapability[]
  permissions: Readonly<{
    profileId: string
    policyVersion: string
  }>
  budgetProfile: Readonly<{
    profileId: string
    version: string
  }>
}>
~~~

字段约束：

- agentId 在 run 内唯一，并进入所有 AgentEvent。
- role 是运行时角色，不与 ChatMessage.role 合并。
- model 是稳定的逻辑路由绑定，例如 supervisor-quality，不是某次调用实际落到的 Provider/model。Router fallback 可改变实际目标；实际 provider_id、model_id、target_id 必须记录在每个 model attempt 事件中，不能修改 identity。
- capabilities 是 Agent 能做什么；它不同于模型能力（tool calling、context window）和工具属性（mutating、network）。
- permissions 保存声明性 profile/version，不保存可变 PermissionManager 或密钥。
- budgetProfile 保存策略引用，不保存正在变化的计数器。

### 3.4 构造与校验

AgentIdentity 应只由受信任的 Runtime/Orchestrator 根据 registry 配置构造，不接受模型输出直接创建或扩权。启动前校验：

1. role、routingProfile、permission profile、budget profile 均存在。
2. capabilities 不超过 role ceiling。
3. model binding 可被 Model Registry 解析，但实际 target 尚未注入消息。
4. identity 不含 API key、原始 prompt、可变状态或长生命周期服务。
5. resume 时持久化身份与当前策略取更严格者；策略版本变化不得静默扩大权限。

## 4. Agent Context Design

### 4.1 目标与位置

建议在未来的 src/runtime/agent-context.ts 定义 AgentContext。它是一次 Agent 执行所需的显式、不可变依赖容器；不是进程级单例，也不以 AsyncLocalStorage 作为唯一身份来源。显式传递可避免并发 Executor 串用 run_id 或预算。

~~~ts
type AgentContext<TState extends AgentStateView = AgentStateView> = Readonly<{
  runId: string
  taskId: string
  sessionId?: string
  turnId: string
  stepId?: string
  attempt: number
  agentIdentity: AgentIdentity
  state: TState
  traceContext: TraceContext
  trace: TraceEmitter
  tools: ScopedToolRegistry
  budget: BudgetHandle
  permissionManager?: PermissionManager
  signal: AbortSignal
}>
~~~

用户要求的最小字段 run_id、task_id、agent_identity、state、trace_context 均为强制项；其余字段解决当前真实调用链的关联、权限、预算与取消问题。

### 4.2 State 契约

state 不应直接暴露可变的 MultiAgentRunState。推荐使用带 revision 的角色视图：

~~~ts
type AgentStateView = Readonly<{
  revision: number
  readSnapshot(): Readonly<unknown>
  readArtifact(ref: ArtifactRef): Promise<Readonly<unknown>>
}>

type AgentDecision<TResult> = Readonly<{
  basedOnRevision: number
  result: TResult
  proposedEvents: readonly StateMutation[]
}>
~~~

- Supervisor 看到目标、计划摘要、步骤状态与允许的结果摘要。
- Executor 只看到当前 assignment、依赖产物和其工具范围。
- Reviewer 看到待审产物和成功标准，不获得写入工作区权限。
- Agent 返回 decision/result；Orchestrator/StateStore 是唯一提交者，并负责 revision/CAS。这样才是“共享状态”，而不是“共享一个可随意写的对象”。

Phase 9.2 不迁移现有 session 消息所有权：CLI/TTY 仍管理 ChatMessage[] 和 saveSession()；Multi-Agent 仍由现有 Orchestrator/state store 管理 checkpoint。AgentContext 只持有 scoped view/handle，为后续统一留出边界。

### 4.3 与 runAgentTurn() 的兼容映射

AgentRuntime 持有 AgentContext，再将它映射为现有参数：

| AgentContext / Runtime 服务 | 现有 runAgentTurn() 参数 |
|---|---|
| 固定后的 ModelSession adapter | model |
| context.tools | tools |
| 现有 session/message state | messages |
| workspace binding | cwd |
| context.permissionManager | permissions |
| Budget profile 中兼容的 step limit | maxSteps（仅显式配置时） |
| Trace bridge + UI observer | observer |
| 现有终端 callbacks | callbacks |

Foundation 阶段不改变 runAgentTurn() 的返回值 ChatMessage[]。后续若需结构化 AgentRunResult，由外层 Runtime 根据 observer 事件和消息增量生成，避免让旧调用者一次性迁移。

## 5. Unified Trace Design

### 5.1 当前三套 Trace

| Trace | 代码位置 | 当前 envelope / 主要字段 | 已有能力 | 关键缺失 |
|---|---|---|---|---|
| Harness trace | src/debug/harness-trace.ts:9-85、204-264；Loop emit 在 src/agent-loop.ts:150-155、193-358、543-714 | schema_version、run_id、sequence、event_type、timestamp、turn_index、开放 payload | 单调序号、模型/工具耗时、summary/full、脱敏、snapshot | task/agent/role、actual provider target、统一 status、cost、retry/fallback；summary 未复制 AgentStep.usage |
| Multi-Agent trace | src/multi-agent/types.ts:220-237；src/multi-agent/state-store.ts:56-65；src/multi-agent/orchestrator.ts:388-399 | timestamp、run_id、event_type、plan/step/attempt 和累计计数 | 计划/状态转换、checkpoint/resume 关联 | schema/event ID/sequence、task/agent/model、tokens/cost、统一 latency/status、统一脱敏 |
| Planner trace | src/multi-agent/live-planner/types.ts:138-166；live-planner-agent.ts:63-70、106-235 | provider_id、model_id、request_id、attempt、latency_ms、tokens、parse/validation/error | 请求尝试、usage、repair 和校验可见 | schema/run/task/agent/role、sequence/span、工具/状态；成功 trace 通常只在局部数组 |

三者都具有 event_type 和 timestamp；Harness 与 Multi-Agent 具有 run_id。其余字段发生漂移：

- Harness 使用 duration_ms，Planner 使用 latency_ms，Multi-Agent 的 durationMs 位于结果对象而非统一事件。
- Harness 使用 model_name，Planner 使用 model_id，Multi-Agent trace 没有模型字段。
- Harness 的 turn_index、Multi-Agent 的 step_attempt、Planner 的 attempt 代表三种不同层级，不能合并成一个 attempt。
- Harness 的 ok/termination_reason、Multi-Agent 状态转换、Planner parse/validation status 没有统一状态词表。

HarnessTraceEventType 虽然列出了部分 Planner/Multi-Agent 字符串，但生产者、envelope 和落盘并未统一。类型 union 的表面合并不等于统一 Trace。

### 5.2 AgentEvent schema

建议统一事件版本从 schema_version: 2 开始，不覆写旧 v1 文件。

~~~ts
type AgentEventStatus =
  | 'observed'
  | 'started'
  | 'succeeded'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'budget_exceeded'

type AgentEvent = {
  schema_version: 2
  event_id: string
  sequence: number
  event_type: AgentEventType
  timestamp: string
  status: AgentEventStatus

  run_id: string
  task_id: string
  trace_id: string
  span_id: string
  parent_span_id?: string
  session_id?: string

  agent_id: string | null
  agent_role: AgentRole | null
  step_id?: string
  turn_index?: number
  agent_attempt?: number

  provider_id?: string
  model_target_id?: string
  model: string | null
  invocation_id?: string
  request_id?: string
  provider_attempt?: number
  router_fallback_index?: number

  input_tokens: number | null
  output_tokens: number | null
  total_tokens: number | null
  latency_ms: number | null
  cost?: {
    amount_micros: number
    currency: string
    estimated: boolean
    pricing_version?: string
  }

  tool_name: string | null
  tool_call?: {
    id: string
    input_summary?: unknown
    idempotency_key?: string
  }
  tool_result: {
    ok: boolean
    output_summary?: string
    output_bytes?: number
    artifact_ref?: string
  } | null

  budget?: {
    scope_id: string
    reservation_id?: string
    delta?: BudgetUsage
    remaining?: BudgetUsage
    reason?: string
  }
  error?: NormalizedError
  payload?: Record<string, unknown>
}
~~~

用户要求的 event_id、run_id、task_id、agent_id、agent_role、model、event_type、timestamp、input_tokens、output_tokens、latency、tool_name、tool_result 和 status 均是统一 envelope 的显式字段。对某类事件不适用或 Provider 未报告的值写 null，不能把“未知”伪装成精确的 0。

关键语义：

- event_id 全局唯一；sequence 在单个 run 内严格单调，排序不依赖墙钟时间。
- Agent 领域事件的 agent_id/agent_role 必须非 null；没有 Agent actor 的根 runtime/checkpoint 事件显式写 null，不能伪造成 SINGLE 或某个 Supervisor。
- model 只在 Router 已解析实际 target 的事件中填写。AgentIdentity.model 仍是逻辑绑定。
- agent_attempt、provider_attempt、router_fallback_index 分开计数。
- 默认不记录原始 prompt、完整 tool input/output 或密钥，只记录统一脱敏后的摘要和 artifact reference。
- tool_call.id 优先保留模型调用 ID；Runtime 可另发 invocation_id，但不能破坏 Tool Result 回传所需关联。
- cost 必须带币种、估算标志和可选 pricing version，避免未来价格变化使历史数据不可解释。

建议的最小事件族：

| 领域 | 事件 |
|---|---|
| Runtime | runtime_started、runtime_completed、runtime_failed、runtime_cancelled |
| Agent | agent_started、agent_step_started、agent_step_completed、agent_retry_scheduled、agent_completed |
| Model/Router | model_route_selected、model_request_started、provider_attempt_started、provider_attempt_completed、provider_retry_scheduled、model_fallback_selected、model_response |
| Tool | tool_policy_allowed、tool_policy_denied、tool_call_started、tool_call_completed |
| State | checkpoint_started、checkpoint_completed、state_transition |
| Budget | budget_reserved、budget_settled、budget_warning、budget_exceeded |

### 5.3 生成层选择

选择 B：Runtime 层拥有统一 Trace。

这并不表示只有 Runtime 才能产生领域事实，而是由各层报告事实、Runtime 统一封装：

| 层 | 应报告的事实 |
|---|---|
| Agent Loop | context check、内部 step、termination、await_user |
| Model/Provider | 实际 target、request、physical attempt、retry、usage |
| Tool boundary | scope decision、调用、结果、policy error |
| Orchestrator | plan、assignment、review、replan、state transition |
| BudgetManager | reserve、settle、warning、exceeded |
| Runtime / TraceCollector | 注入 identity/span/sequence/timestamp/status，校验、脱敏、分发和健康状态 |

只选 A（Agent）会漏掉 Provider 内部 retry、Router fallback 和执行前工具策略；只选 C（Model）无法知道 task/role/tool/state；只选 D（Tool）无法覆盖完整生命周期。因此 B 是唯一能够维护端到端关联和顺序的所有权边界。

### 5.4 TraceCollector

建议模块：src/runtime/trace/agent-event.ts、trace-context.ts、trace-collector.ts、sinks/*。

~~~ts
interface TraceCollector {
  bind(context: TraceContext): TraceEmitter
  emitRoot(input: RootAgentEventInput): Promise<AgentEvent>
  flush(): Promise<void>
  close(): Promise<void>
  health(): Readonly<{
    incomplete: boolean
    errors: readonly string[]
  }>
}

interface TraceEmitter {
  emit(input: AgentEventInput): Promise<AgentEvent>
  childSpan(input: SpanInput): TraceEmitter
}

interface TraceSink {
  write(event: AgentEvent): Promise<void>
  flush?(): Promise<void>
  close?(): Promise<void>
}
~~~

实现不变量：

1. 根 Collector 是 run-scoped，只持有不可变的 run/task/trace identity；AgentContext.traceContext 保存不可变关联字段，AgentContext.trace 持有 collector.bind(agent/span context) 返回的 per-agent TraceEmitter。所有 emitter 共享同一个根序号和 sinks，但不能覆写各自 actor identity。
2. 没有 Agent actor 的 runtime/checkpoint 事件通过 emitRoot() 产生，agent_id/agent_role 为 null；不得借用任一 Agent emitter。
3. 单一串行分配点在接收事件时分配 sequence，未来并发 Executor 也得到 run 内确定顺序。
4. schema 校验和现有 trace-redaction 发生在写入任何 sink 之前。
5. InMemory sink 用于 Runtime 得出 termination/usage；durable sink 失败不得改变 Agent 消息和工具行为，但 Runtime 结果必须标 traceIncomplete。
6. Trace 不是预算或状态的唯一事实源。Budget ledger/checkpoint 必须独立可靠地持久化。
7. resume 从 checkpoint 中的 lastSequence 继续；重复 operation/event 以稳定 ID 去重，不能从 1 重新开始制造冲突。
8. emit() 先同步完成 envelope/sequence 分配并进入有界内存队列；普通 durable sink 写入不阻塞模型/工具关键路径，flush() 才等待落盘。队列满时按 durability policy fail-fast 或标 incomplete，禁止无界内存增长。

### 5.5 兼容现有 Trace

采用 adapter + dual-write，而不是一次迁移：

1. 保留 AgentLoopObserver 和 HarnessTraceRecorder。
2. AgentLoopTraceBridge 将旧 Loop 事件映射为 AgentEvent；Composite observer 可同时写旧 recorder 与新 collector。
3. 旧 recorder 使用 Runtime 分配的同一个 runId，旧 trace.jsonl、summary 和 snapshot 格式不变。
4. MultiAgentTraceBridge 在 StateStore 继续写旧格式的同时产生 v2 事件。
5. PlannerTraceBridge 保留现有 callback/benchmark 数组，同时将事件写入 collector。
6. duration_ms 映射为 latency_ms，model_name 映射为 model，旧 payload 放入 payload.legacy；tokens 应直接从 AgentStep.usage 提取，不能依赖会丢 usage 的 Harness responseSummary()。
7. 三类 evaluator 全部验证 v2 后，才能分别停掉 dual-write；schema v1 reader 不删除。

现有 observer 在 src/agent-loop.ts:150-155 会吞掉异常，属于 best-effort telemetry。它不能承担预算、安全策略或 Runtime 完成状态；collector 故障隔离要保留这一行为，同时显式暴露不完整状态。

另一个迁移陷阱是 src/agent-loop.ts:552-578 的旧 observer 事件会依据 ToolResult.ok 推断 permission decision，普通工具失败也可能被表示成 denied。v2 bridge 必须从明确的 scope/PermissionManager 决策点产生 tool_policy_* 事件，不能延续这一推断。

## 6. Budget Management Design

### 6.1 当前预算机制

| 机制 | 代码 | 能控制什么 | 缺口 |
|---|---|---|---|
| runAgentTurn.maxSteps | src/agent-loop.ts:117-139、188-190 | Loop iteration | CLI/TTY 不传，因此默认无界；不是 token/cost/tool/timeout |
| MultiAgentBudgets | src/multi-agent/types.ts:108-117、249-259；检查在 orchestrator.ts:371-379 | Planner/Executor/Tool/Replan/step/duration 等聚合计数 | 多项为执行后再以 > 检查，可超一次或整批；artifact limits 未落实；不能取消进行中的调用 |
| LiveModelBudgetTracker | src/multi-agent/live-planner/budget.ts:21-88 | requests/tokens/failures/duration | 不见 Provider physical retry；失败 usage/缺失 usage 可能记 0；无 cost/tool |
| Real Agent E2E wrapper | src/evaluation/agent-live.ts:163-197 | 外层 model.next 和 tool preflight | adapter 内 retry 不可见；timeout/stream 路径不统一 |

此外，compact/context collapse 也会调用模型，见 src/compact/compact.ts:162-164 和 src/compact/context-collapse.ts:656-658；它们不能成为“免费”的隐藏请求。Memory prompt chars、tool-result visible chars 等内容大小限制不属于执行预算账本，应继续作为独立的内容策略。

### 6.2 所属层

BudgetManager 属于 Runtime 层。

- Agent 层只能看见本角色/assignment 的 BudgetHandle，看不见 Router fallback 或兄弟 Agent。
- Model 层适合执行 request-local max output tokens 并报告 usage，但看不见工具、Agent retry 和共享 run。
- Runtime 能同时约束 Agent retry、logical model request、physical Provider attempt、Router fallback、Tool side effect 和统一 deadline。

Orchestrator 可以创建/请求 child scope，但根账本和最终裁决仍由 Runtime 所有。

### 6.3 BudgetProfile、Ledger 与接口

~~~ts
type BudgetLimits = {
  maxTurns?: number
  maxAgentSteps?: number
  maxAgentRetries?: number
  maxModelRequests?: number
  maxProviderAttempts?: number
  maxProviderRetries?: number
  maxRouterFallbacks?: number
  maxToolCalls?: number
  maxInputTokens?: number
  maxOutputTokens?: number
  maxTotalTokens?: number
  maxCostMicros?: number
  maxDurationMs?: number
  maxArtifacts?: number
  maxArtifactBytes?: number
}

interface BudgetHandle {
  checkBudget(delta: BudgetUsage): BudgetDecision
  consume(
    delta: BudgetUsage,
    operation: BudgetOperation
  ): Promise<BudgetSnapshot>
  reserve(
    estimate: BudgetUsage,
    operation: BudgetOperation
  ): Promise<BudgetReservation>
  settle(
    reservationId: string,
    actual: BudgetUsage,
    outcome: BudgetOutcome
  ): Promise<BudgetSnapshot>
  release(
    reservationId: string,
    reason: string
  ): Promise<BudgetSnapshot>
  remaining(): BudgetRemaining
  exceeded(): readonly BudgetViolation[]
  child(scope: BudgetScope, limits: BudgetLimits): BudgetHandle
  snapshot(): BudgetSnapshot
  readonly signal: AbortSignal
}

interface BudgetLedgerStore {
  create(runId: string, profile: BudgetProfile): Promise<BudgetLedger>
  load(runId: string): Promise<BudgetLedger | undefined>
  transact(
    runId: string,
    expectedRevision: number,
    mutation: BudgetMutation
  ): Promise<BudgetLedger>
}
~~~

这对应概念接口 check_budget()、consume()、remaining()、exceeded()，并增加并发安全必需的 reserve()/settle()/release()：

- checkBudget() 只做只读预览，不是授权。
- consume() 对 turn/retry/fallback/tool-call 等已知离散量做原子“检查并消费”。
- reserve() 在 Provider dispatch 或 Tool side effect 前原子预留未知的 token/cost/time/artifact 上限。
- settle() 用实际 usage 或带 estimated=true 的保守估算结算。
- release() 只释放确定没有发生副作用/计费的预留。
- remaining() 必须扣除 consumed + reserved。
- exceeded() 返回维度、limit、consumed、reserved 和 operation identity。

BudgetProfile 是不可变限制和策略；BudgetLedger 是可持久化的消费/预留事实。层级为 run → task → agent assignment → model/tool operation。child 可比父级更严格，但不能突破父限制。每次 mutation 使用稳定 operation_id，checkpoint replay 必须幂等。

### 6.4 Ledger 持久化与 durable-ack

根 BudgetManager 由 Runtime composition root 创建；Multi-Agent 模式由 Orchestrator 在 run 启动/恢复时加载并注入同一个根 manager，不能由每个 AgentRuntime 自行创建。BudgetLedgerStore 是账本唯一持久化端，MultiAgent checkpoint 只保存 ledger revision/digest 引用，不复制另一套可漂移的计数器。

严格受管模式的边界：

1. 新 run 先 create ledger；resume 必须先按 run_id load ledger、未决 reservations 和 deadline，再允许任何 Agent 启动。
2. reserve()/consume() 通过 store transaction 原子检查父子 limits、operation_id 和 expected revision。
3. reserve() 只有在持久化 transaction 成功返回后才算授权；Provider dispatch 或 Tool side effect 必须等待这个 durable ack。
4. store 写入失败或 revision conflict 未解决时，不 dispatch；Runtime 返回 blocked/failed，并产生能够写入的故障信号。
5. settle()/release() 同样持久化且幂等。外部副作用成功但 settle 失败时保留 pending reservation，恢复后 reconciliation；不能假设“未结算即未执行”。
6. Budget transaction 与外部 Provider/Tool 无法形成数据库原子事务，因此使用 write-ahead reservation + operation/idempotency key。对不支持幂等的 mutation，resume 必须人工/Reviewer reconciliation。

Legacy/observe-only 模式可以使用内存 ledger 以保持 Phase 8 行为，但必须标 durability=memory、accounting_quality=partial，且不能宣称 crash-safe、strict budget 或 safe resume。

建议指标定义：

- turns：一次顶层 AgentRuntime.runTurn()。
- agentSteps：一次 Agent Loop decision iteration，兼容现有 maxSteps。
- modelRequests：一次逻辑模型调用，包括 compact/collapse/repair。
- providerAttempts：一次实际 HTTP/SSE dispatch。
- providerRetries：同一 target 首次 dispatch 后的额外 dispatch。
- routerFallbacks：切换到另一个 target。
- agentRetries：同 task/step 的新 Agent attempt。
- toolCalls：每个工具执行边界前的调用尝试；status 再区分 policy denied、failed、succeeded。

必须同时提供 maxProviderAttempts。若只分别限制 retry、fallback 和 Agent retry，三者仍可能形成乘法放大。

### 6.5 防止 retry / fallback 预算失控

~~~text
Agent attempt（消费 agentRetries）
  -> logical model invocation（消费 modelRequests）
     -> Router primary target
        -> physical attempt #1（预留 token/cost/time）
        -> same-target retry（消费 providerRetries，再预留）
     -> target exhausted
     -> Router fallback（消费 routerFallbacks）
        -> physical attempt（继续使用同一根账本）
  -> 每个 physical attempt 恰好结算一次
~~~

规则：

1. Provider retry、Router fallback、Agent retry 和 Planner repair 全部继承同一个 run/task 根账本，任何层级不得新建“满额”预算。
2. 每次 physical dispatch 前 reserve；Provider 内部重试必须暴露 attempt hook，或将 retry policy 上移到 Runtime。无法观测的 legacy retry 只能标 accounting_quality=logical/partial，不能宣称已控制物理请求。
3. Provider 失败但已经产生计费/usage 时仍结算；usage 缺失不得写 0，使用保守估算并标 estimated。
4. Router fallback 是新 target，单独预留和记录，但 fallback counter 不重复计算同一 attempt 的 tokens/cost。
5. 实际 usage 超过 reservation 时记录真实消耗、将 scope 标 exhausted 并禁止后续动作；已发生的成本不能回滚。
6. backoff 与 Retry-After 使用同一个 Runtime deadline；sleep 裁剪到剩余时间。budget exceeded/cancelled 不得进入 retry/fallback。
7. Tool 按调用逐个做 scope → budget → permission → execute，禁止先执行一批再累计。
8. mutating tool 的 Agent retry/resume 需要 idempotency key 或执行记录，防止重复副作用。
9. 一个 AbortController 的 signal 必须贯穿 Provider、SSE、Tool、shell 和 MCP；仅 Promise.race 停止等待不等于停止副作用。
10. reservation 在副作用前持久化；crash 后未决 reservation 保守按已消费处理，或进入明确 reconciliation，不能自动归零。

为避免 current maxSteps 的行为变化，Single Agent 默认先采用 legacy-unbounded / observe-only profile；调用者显式传入 maxSteps 时才映射到 maxAgentSteps。未来若为默认 CLI 设置有限值，应作为单独的用户可见发布变更，而不是 Foundation 的隐式默认。

## 7. Scoped Tool Registry Design

### 7.1 当前 Tool Framework 与权限边界

- createDefaultToolRegistry() 在 src/tools/index.ts:42-66 注册 12 个内置工具；MCP 在 src/tools/index.ts:68-80 动态加入同一 registry。
- ToolDefinition 只有 name、description、inputSchema、Zod schema、run，见 src/tool.ts:30-36；没有 role/capability/risk metadata。
- ToolRegistry.list/find/execute 位于 src/tool.ts:60-127。execute 只检查工具存在、输入 schema，再调用 tool.run。
- PermissionManager 位于 src/permissions.ts:156-495，控制 path、command、edit 的资源访问与用户审批。cwd 内路径会直接允许，见 src/permissions.ts:261-267；它不是 Agent role authorization。
- PlanStep.allowedTools 已存在于 src/multi-agent/types.ts:25-37，但当前主要由 PlanValidator 校验并由 Reviewer 在执行后检查，见 src/multi-agent/plan-validator.ts:131-157 和 src/multi-agent/reviewer.ts:32-55。副作用发生后的 review 不是安全边界。

当前工具名与需求中的概念名对应：

| 概念 | 当前实际 Tool |
|---|---|
| read | read_file |
| search | list_files、grep_files |
| write | write_file、modify_file、edit_file、patch_file |
| shell | run_command |
| interaction | ask_user |
| skill | load_skill |
| network | web_fetch、web_search，以及具有副作用/网络能力的动态 MCP tools |

### 7.2 设计契约

建议未来模块为 src/runtime/scoped-tool-registry.ts，并先提供一个 ToolRegistry-compatible 的不可变 snapshot/factory。长期再提取 ToolCatalog 与 ToolExecutor interface，消除 Provider 对具体 ToolRegistry class 的依赖。

~~~ts
type ToolScopePolicy = Readonly<{
  scopeId: string
  agentId: string
  role: AgentRole
  isolationMode: 'legacy-full' | 'strict-role'
  policyVersion: string
  allowedToolNames: readonly string[]
  deniedToolNames: readonly string[]
}>

interface ScopedToolRegistryContract {
  list(): readonly ToolDefinition<unknown>[]
  find(name: string): ToolDefinition<unknown> | undefined
  execute(
    name: string,
    input: unknown,
    context: ToolContext
  ): Promise<ToolResult>
}
~~~

strict-role 模式下，有效工具集合的唯一公式：

~~~text
model-visible tools
  == executable tools
  == registered
     ∩ role ceiling
     ∩ permission profile
     ∩ (assignment.allowedTools when present, otherwise neutral universe)
     ∩ current hard policy
     - explicit denies
~~~

PlanStep.allowedTools 是不受信任 Agent 的请求，只能收窄，不能扩大 role ceiling。其缺失语义按角色定义：EXECUTOR assignment 缺失时 fail closed；SUPERVISOR/REVIEWER 不依赖 assignment，由固定 role ceiling 约束；SINGLE legacy-full 中缺失是中性条件。用户对路径/命令的批准也只能在既有 role scope 内放行，不能将 Supervisor 升级成 Executor。

SINGLE legacy-full 不套用 strict-role 的 role ceiling/MCP 默认拒绝公式；其有效集合就是当前已注册的 base registry，再由现有 PermissionManager 在执行时裁决。这是兼容模式，不应被描述为角色隔离。

首版角色上限：

| Role | 默认允许 | 默认拒绝 |
|---|---|---|
| SINGLE | legacy-full 默认直接使用现有 base registry，保持包括 MCP 在内的 Phase 8 行为 | 继续由现有 PermissionManager 决定；只有显式选择 strict-role 才启用新 deny policy |
| SUPERVISOR | read_file、list_files、grep_files；ask_user/load_skill 仅在显式策略中加入 | 所有 write/edit/patch、run_command、web、未知或有副作用的 MCP |
| EXECUTOR | read 工具；按 assignment 允许 write/edit/patch/run_command | assignment 未列出的工具；web/MCP 必须显式授权 |
| REVIEWER | read_file、list_files、grep_files，未来专用 artifact inspector | write、shell、network、mutation |

### 7.3 执行顺序与安全保证

~~~text
1. registered catalog lookup
2. role ceiling / capability / assignment / explicit deny
3. consume tool-call attempt quota
4. Zod input validation
5. reserve side-effect/token/time budget
6. existing PermissionManager path/edit/command approval
7. ToolDefinition.run
8. Budget settle/release + AgentEvent
~~~

无论输入是否有效，tool-call attempt quota 都可计数以防滥用；只有 schema 有效后才预留可能发生的副作用资源。若 permission 拒绝或执行未 dispatch，释放尚未使用的 reservation，但不退还 attempt 计数。角色 scope 和预算必须在任何 ToolDefinition.run/副作用前。拒绝使用稳定的 policy error，并返回兼容的 ToolResult { ok: false, output }；同时发送 tool_policy_denied。未来可给 ToolResult 增加可选 errorCode，但不能在 Foundation 强制所有旧工具改签名。

Supervisor 无法调用危险工具的保证来自四道边界：

1. Provider schema 中不展示危险工具。
2. 即使模型伪造工具名，execute 也以同一 predicate 拒绝，且底层 run 调用次数为 0。
3. explicit deny / role ceiling 高于 assignment 和用户审批。
4. 在 SUPERVISOR/EXECUTOR/REVIEWER 等 strict-role scope 中，未知、晚加入或无 metadata 的 MCP tool 默认拒绝。

不能只过滤 list()：执行面必须复用相同 policy。也不能只包 execute()：Provider 必须使用 scoped list() 生成 schema。

### 7.4 Provider 绑定与生命周期陷阱

现有 Provider adapter 在构造时绑定 ToolRegistry：

- legacy AnthropicModelAdapter 在 src/anthropic-adapter.ts:304-338 保存 registry 并构造 tools schema。
- Real adapters 的 options.tools 是具体 ToolRegistry，见 src/real-agent/adapters.ts:16-21；请求时由 list() 生成 Provider schema，见 :148-173、254-280。
- CLI 当前先构造 registry/model，见 src/index.ts:97-115。

因此安全顺序必须变为：

~~~text
hydrate root ToolRegistry / MCP
  -> freeze catalog version
  -> build ScopedToolRegistry snapshot
  -> modelFactory(scopedTools) creates ResolvedModelSession
  -> runAgentTurn(modelSession.adapter, scopedTools, ...)
~~~

“沿用预先绑定全量 registry 的 ModelAdapter，只给 Loop 换 scoped registry”会导致模型仍看见危险 schema，禁止用于角色收窄模式。预绑定 legacy adapter 只能走 SINGLE 兼容模式。

首版可由 factory 从 root registry 生成一个 detached、ToolRegistry-compatible 的过滤快照，包装执行入口但不复制 disposer；Provider 和 Loop 接收同一个实例。scope 不允许 addTools/addDisposer/setMcpServers，list() 返回副本/只读视图。strict-role 模式必须先完成 MCP hydration 再建 scope，并把 catalog version/hash 写入 context/trace；无 metadata 的动态 MCP 默认拒绝。SINGLE legacy-full 则直接沿用现有 hydrated base registry，不应用这一拒绝规则，确保当前 MCP 行为不变。

root registry 仍独占 MCP 和其他 disposer，scope.dispose() 不得关闭共享资源。TTY local shortcut 在 src/tty-app.ts:1009-1059 直接调用 args.tools.execute；它不自动受 AgentRuntime 治理。若未来要约束显式本地命令，必须单独将 scoped/budget context 接入，不能在本规范中假装已覆盖。

后续可为 ToolDefinition 增加可选 metadata：readOnly、mutating、network、interactive、parallelSafe、idempotent、requiredPermission。Phase 9.2.4 可先按精确名称的显式 policy 落地；动态 MCP 无 metadata 时只在 strict-role 模式按高风险默认拒绝。

## 8. Agent Runtime Design

### 8.1 选择：新增 facade，不改名或替换 Loop

runAgentTurn() 虽名为 Turn，内部已经是完整的多次模型/工具循环：

- 参数/入口：src/agent-loop.ts:117-137。
- 循环：src/agent-loop.ts:188-190。
- 模型调用：src/agent-loop.ts:330-358。
- 工具执行：src/agent-loop.ts:543-620。
- Tool Call/Result 成对写入消息：src/agent-loop.ts:638-659。
- final、await_user、max_steps 等终止：src/agent-loop.ts:360-489、519-534、668-715。

把它改名成 runAgentLoop() 不会创造新的架构边界，却会破坏调用者。最小侵入方案是保留它作为 kernel，在外层新增 AgentRuntime.runTurn() facade。

~~~text
AgentRuntime
  |
  +-- SingleAgentMode
  |     +-- legacy composition
  |     +-- runAgentTurn() kernel
  |
  +-- SupervisorExecutorMode
        +-- MultiAgentOrchestrator
              +-- Supervisor AgentRuntime -> runAgentTurn()
              +-- Executor AgentRuntime   -> runAgentTurn()
              +-- Reviewer AgentRuntime   -> runAgentTurn()
~~~

Phase 9.2 只定义并验证 Foundation；默认 CLI 初期仍直接调用旧入口。完成 parity 门禁后再把 composition root 切到 SingleAgentMode，kernel 不删除。

### 8.2 AgentRuntime 职责

~~~ts
interface AgentRuntime {
  runTurn(input: AgentRunInput, context: AgentContext): Promise<AgentRunResult>
}

type AgentRunResult = {
  messages: ChatMessage[]
  terminationReason: AgentTerminationReason
  usage: BudgetSnapshot
  toolCalls: readonly ToolInvocationSummary[]
  traceIncomplete: boolean
}
~~~

Runtime 负责：

1. 创建/校验 AgentContext 和 ID 关联。
2. 在 Loop 前完成 Model Registry/Router 解析，构造绑定 scoped tools 的 ResolvedModelSession；固定的是路由计划、tool catalog 和 context strategy，禁止在 Loop 内无记录地临时换 target。
3. 注入 ScopedToolRegistry、BudgetHandle、TraceCollector/bridge 和 AbortSignal。
4. 合并 UI observer 与 Trace observer，保留 callback 顺序。
5. 从 in-memory trace 和消息增量生成结构化 AgentRunResult。
6. 失败时完成 budget/trace 清理，然后重抛原异常，保持现有 CLI/TTY catch 语义。

Runtime 不负责：

- 重写模型/工具消息协议。
- 复制压缩、thinking recovery、empty response recovery 或 Tool Result 回传逻辑。
- 实现 DAG scheduling、review 或 replan。
- 在 Phase 9.2 自动保存 Session。

ResolvedModelSession 可以持有启动时已确定的 primary target 与有界 fallback chain。fallback 必须显式 Trace、共享预算并验证 canonical message/tool/thinking 与 context-window 策略兼容；不兼容的 target 不能在当前 Loop 中热切换，而应终止该 Agent attempt，并在同一根预算下启动新的受管 attempt。

### 8.3 Loop、Tool 与 State 的所有权

| 关注点 | Phase 9.2 所有者 | 理由 |
|---|---|---|
| Agent Loop | runAgentTurn() 保留 | 已由 Phase 8 验证；保持消息顺序与终止语义 |
| Tool execution | 仍在 Loop，通过 scoped/budgeted registry | 保留 callback、observer、Tool Call/Result 配对 |
| Tool/MCP lifecycle | composition root 的 root registry | 防止 scoped view 双重 dispose |
| ChatMessage / Session 保存 | CLI/TTY caller | 避免与 TTY 压缩边界和增量 saveSession 重复 |
| DAG/retry/replan/checkpoint | MultiAgentOrchestrator / StateStore | 已有状态机与注入点 |
| Identity/Trace/Budget/cancel | AgentRuntime | 端到端跨层关联 |

Session resume 只恢复消息和 collapse 状态，不恢复工具副作用、budget reservation、trace sequence 或 Agent identity，因此 Session 不是 Runtime checkpoint。

Caller/UI 在 Foundation 阶段继续负责 system prompt 刷新、PermissionManager.beginTurn/endTurn、callbacks 和保存。TTY 会在 src/tty-app.ts:1793-1807 构造带交互 handler 的最终 PermissionManager；AgentContext 必须绑定最终实际实例，不能在 src/index.ts 过早快照另一个 manager。

终止原因目前主要通过 observer 暴露，而 observer 错误会被吞。Runtime 应以 InMemory collector + message delta 双源推导结果；durable sink 失败只设置 traceIncomplete。它不能把 best-effort observer 当作状态、安全或预算裁决来源。

### 8.4 Multi-Agent 接入

现有 MultiAgentOrchestrator 已经支持注入 planner、executor、reviewer，见 src/multi-agent/orchestrator.ts:40-53；默认仍使用 mock/scripted 组件，见 :67-72。Phase 9.3 的 ProductionExecutorAgent 可实现当前 ExecutorAgent interface：

~~~text
ExecuteStepRequest
  -> RuntimeContextFactory(role=EXECUTOR, same run_id/task_id)
  -> scoped tools = role policy ∩ PlanStep.allowedTools
  -> AgentRuntime.runTurn()
  -> convert AgentRunResult to StepExecutionResult
~~~

Supervisor 和 Reviewer 同样通过各自 AgentIdentity/Context 接入，不改 Orchestrator 的状态机。MockExecutor 直接进行文件访问且不经过生产 tool boundary，仍只用于 deterministic tests，不能直接升级为真实执行器。

一个 run 内各 Agent 使用不同 agent_id、role、logical model binding、bound TraceEmitter 和 child budget，但共享 run_id、task_id、根 TraceCollector、根 BudgetLedger 与 StateStore。各 Agent 只能拿到角色化 StateView，提交仍由 Orchestrator 串行完成。

## 9. Compatibility Strategy

### 9.1 必须保持的外部契约

| 契约 | Foundation 策略 |
|---|---|
| runAgentTurn 导出与签名 | 保留名称、现有参数、callbacks 和 Promise<ChatMessage[]> 返回 |
| Agent Loop 行为 | final、单/并行 tools、tool failure、await_user、max_steps、empty/thinking recovery、progress/streaming、snip/compact/collapse 均由旧 kernel 处理 |
| ModelAdapter | 继续是 Loop 面向的最小端口；Runtime 通过 model factory/session 提供实例 |
| ChatMessage / ToolResult | 不新增强制字段，不改变 Provider round-trip |
| 默认 CLI/TTY | Foundation 初期不切换；shadow/parity 通过后才由 composition root 选择 SingleAgentMode |
| Session JSONL | 旧 envelope 和 loader 保持；identity/trace 不强塞进 ChatMessage |
| Harness trace v1 | 继续产生和读取；新 schema 用 bridge dual-write |
| Multi-Agent mock | 默认 deterministic path 保持；Production Executor 作为新注入实现 |
| MCP lifecycle | root registry hydrate/dispose；scope 无资源所有权 |
| 错误语义 | Runtime 清理后重抛原错误，不把异常悄然改为成功返回的 failure object |

### 9.2 分层启用

~~~text
Stage 0：现状
CLI/TTY -> runAgentTurn()

Stage 1：离线 shadow
测试/评估 -> AgentRuntime(SingleAgentMode) -> runAgentTurn()
默认 CLI 仍走现状

Stage 2：可选入口
composition root 显式选择 legacy 或 Runtime
legacy 为默认；记录 parity 差异

Stage 3：默认 SingleAgentMode
通过全部门禁后，CLI/TTY -> AgentRuntime -> runAgentTurn()
保留直接 kernel 入口给测试/低层调用者

Stage 4：Phase 9.3 Multi-Agent
MultiAgentOrchestrator -> role AgentRuntime -> runAgentTurn()
~~~

这里的 shadow 只应使用 fake/offline model、collector 和 tool fixtures，不得把同一真实用户请求执行两次，更不能 shadow 执行 mutating tool。

### 9.3 兼容模式与受管模式

为避免安全能力被误报，应明确两种能力等级：

- Legacy compatibility：调用者传入已构造的 ModelAdapter 和 base ToolRegistry。可复用 identity/逻辑 Trace，但不能保证 Provider physical-attempt 预算或角色工具 schema 收窄。
- Managed runtime：调用者提供 model factory/registry binding；Runtime 先构造 ScopedToolRegistry，再构造 ResolvedModelSession，并能观察 physical attempt。只有该模式可以声明 strict budget 和 role isolation。

不允许在 legacy 路径上输出 strict=true。Trace 应记录 accounting_quality 和 isolation_mode，至少区分 logical/partial 与 physical/strict。

### 9.4 状态与恢复兼容

- 旧 Session loader 忽略未知的可选 correlation metadata，但新 runtime state 不依赖 session JSONL。
- Multi-Agent checkpoint 的 schema 升级必须有显式 version/migrator；resume 保持原 run_id/task_id/agent assignment history、budget ledger、last trace sequence 和未决 reservation。
- resume 时使用“持久化 scope ∩ 当前策略”的交集。新策略更严格时收窄；不能因旧 checkpoint 而恢复已撤销权限。
- 若 mutation 的幂等性未知，恢复前进入 reconciliation/review，不能自动重放。
- Trace sink 不可用时可继续 Agent 行为，但 checkpoint/budget ledger 写入失败是否继续应由 durability policy 决定，不能与 telemetry 故障混为一谈。

## 10. Test Strategy

本节是未来实施的测试设计；本阶段按约束没有执行任何测试。415/415 是 Phase 8 提供的回归基线，不代表本阶段重新验证。

### 10.1 现有回归面

package.json 的 test 命令是 node test/run-tests.mjs；runner 加载 test/*.test.ts，当前静态扫描为 35 个测试文件。当前直接锁定关键契约的测试包括：

| 范围 | 现有测试/入口 | 未来可能受影响的原因 |
|---|---|---|
| Loop observer / streaming | test/agent-loop-observer.test.ts | composite observer、事件顺序、sink failure isolation |
| Thinking / tool round-trip | test/anthropic-thinking-roundtrip.test.ts | Runtime wrapper 不得改变消息顺序 |
| Provider usage | test/provider-usage-ingestion.test.ts | AgentEvent/Budget usage 映射 |
| Compact / context | test/snip-compact.test.ts | compact model request 计费与固定 target |
| Tool budget / orphan messages | test/real-agent.test.ts | preflight denial 不得留下孤立 tool-call message |
| Harness trace | test/harness-trace.test.ts、test/trace-redaction.test.ts | v1 dual-write、脱敏、故障隔离 |
| Live Planner budget | test/live-planner.test.ts | 旧 tracker 与新 bridge 的计数边界 |
| Multi-Agent state/budget | test/multi-agent.test.ts | checkpoint、resume、retry/replan、mock 默认路径 |
| Session | test/session.test.ts | JSONL envelope、增量保存、resume |
| Evaluation callers | src/evaluation/runner.ts、src/evaluation/agent-live.ts | 它们直接调用 kernel，不能只测 CLI |

当前缺少覆盖 runTtyApp → runAgentTurn → saveSession 的完整链路测试。默认 CLI/TTY 切换到 Runtime 前应补一条离线 smoke fixture，尤其验证 PermissionManager 最终实例与压缩后的增量保存。

### 10.2 Phase 9.2 Contract Tests

#### Identity Test

1. 调用者提供的 run_id/task_id/agent_id 原样传播；缺失 ID 只在 RuntimeContextFactory boundary 生成一次。
2. 同一 turn 的所有事件共享 run/task/agent；不同角色共享 run/task、具有不同 agent_id。
3. AgentIdentity 对调用方 mutation 不敏感；role/model/capabilities/permissions/budget_profile 完整且可验证。
4. session_id 不被隐式当作 run_id/task_id，identity 不写进 ChatMessage 或破坏旧 Session JSONL。
5. retry 保持 task/run/agent identity，并只增加准确的 attempt；从头 rerun 新建 run_id。
6. logical model binding 在 Router fallback 时不变，事件中的实际 model target 正确变化。

#### Trace Test

1. Phase 9.2.2 使用同一 fake fixture 比较旧 observer 与 composite observer/bridge，messages 和 callback 顺序相同；direct/facade parity 留给 9.2 集成门禁。
2. runtime_started → model/tool events → runtime_completed/failed 顺序成立，sequence 单调，tool call/result ID 成对。
3. 必填 identity/status 字段齐全；未知 token/latency 为 null/absent 而不是 0。
4. durable sink 抛错不改变最终 messages；TraceCollector.health().incomplete 为 true，InMemory collector 仍可得到 termination；集成门禁再验证 AgentRunResult.traceIncomplete。
5. summary/full 均执行 redaction；无原始 secret、完整敏感 tool output 泄漏。
6. v1/v2 bridge 对同一领域事实语义等价，旧 reader/golden 不变。
7. resume 从 lastSequence 继续；重复 event/operation ID 幂等。
8. model exception 产生 failed 事件，不能只留下没有闭合的 started。

#### Budget Test

1. check/reserve/consume/settle/release/remaining/exceeded 的等号边界、原子性和幂等结算；使用 fake clock。
2. reserve 失败后 Provider/Tool 实际调用次数为 0。
3. Provider 每个 physical retry、Router fallback、Agent retry 共用父预算；失败/计费 attempt 也正确结算。
4. child budget 不能突破父级，两个并发 child 的 reservation 不能超卖。
5. actual usage reconciliation 正确释放差额；usage 缺失走保守 estimated 而非 0。
6. deadline signal 真正传到 fake model/tool 并停止工作；只做 Promise.race 的实现应失败。
7. batch tools 在中途耗尽时不执行后续调用，并保留现有无 orphan message 语义。
8. checkpoint/replay 不重复 consume，未决 reservation 按策略恢复。
9. compact/collapse/repair 均计为 logical model request。

#### Tool Scope Test

1. list/find/execute 使用同一不可变 allowlist；被拒工具的底层 ToolDefinition.run 次数为 0。
2. Provider 收到的 schemas 与 executable tool names 完全相同。
3. Supervisor 即使伪造 run_command/write_file 且用户曾全局批准，也在 permission prompt 和 tool body 前被拒。
4. Executor scope 等于 role ceiling ∩ step allowedTools；step 不能扩权。
5. Reviewer 只读；mutation/shell/network 一律拒绝。
6. scope 与 PermissionManager 取交集，两者都不能扩大对方。
7. strict-role 在 MCP hydration 后建 scope，未知/新工具不会自动扩大 snapshot；SINGLE legacy-full 保持当前 MCP 可见性。
8. scope.dispose 不关闭 root/MCP；root 仍可供其他 Agent 使用。
9. SINGLE scope 与 base registry 的模型 schema、执行结果和 metadata 保持 parity。
10. resume 的有效 policy 是持久化授权与当前更严格策略的交集。

### 10.3 AgentRuntime Compatibility Matrix

每个场景用同一 fake model/tool fixture 比较 direct runAgentTurn 与 facade：

| 场景 | 需比较 |
|---|---|
| final | 完整 messages、termination、callback |
| single / parallel tool calls | call/result 顺序、每个 result ID、工具次数 |
| tool failure / policy denial | isError、继续模型或终止语义、无副作用 |
| await_user | messages 与暂停点 |
| max_steps | 边界不发生 off-by-one |
| empty/thinking retry | retry 次数和诊断内容 |
| progress / streaming | delta 顺序与最终内容 |
| snip / auto compact / context collapse | message shape、额外模型请求预算 |
| observer/sink failure | Agent 结果不变，traceIncomplete 正确 |
| old Session resume | 旧写入 → facade resume → 再保存 → 旧 loader 可读 |

Phase 9.2 实施时的总体门禁：

1. 用户给定的 Phase 8 415/415 套件全部通过。
2. 新 Contract Tests 全部离线通过。
3. Real Agent E2E 入口和默认单 Agent CLI 的调用契约未改变；真实 Provider 验证只在获准的后续阶段执行。
4. 默认路径没有新增有限 maxSteps、tool scope 或 trace 文件副作用。

## 11. Migration Roadmap

四步必须可独立合并和回滚。每一步先增加契约和离线验证，不删除旧实现，不默认改变 CLI。

### 11.1 Phase 9.2.1 — Identity

| 项目 | 内容 |
|---|---|
| 目标 | 定义 AgentRole、AgentIdentity、AgentContext、ID factory/validator；固定 session/task/run/agent/attempt 语义 |
| 未来修改范围 | 新增 runtime identity/context 模块与 contract tests；必要时只增加可选 adapter，不改 Loop、CLI、Session 和 checkpoint schema |
| 风险 | 下层重复生成 ID；把 session 当 run；actual fallback model 写入 immutable identity；共享可变 state |
| 验证方式 | Identity tests；旧 Session JSONL 字节/结构兼容；默认 CLI import/call graph 不变；Phase 8 基线回归 |
| 退出条件 | RuntimeContextFactory 是缺失 ID 的唯一生成点；同 run 多角色关联可证明；类型中无 secret/可变 ledger |

### 11.2 Phase 9.2.2 — Trace

| 项目 | 内容 |
|---|---|
| 目标 | 定义 AgentEvent v2、TraceContext、Composite/InMemory TraceCollector 和三套 legacy bridge |
| 未来修改范围 | 新 runtime/trace 模块、observer adapters 和 tests；不删除 AgentLoopObserver、Harness v1、Multi-Agent/Planner 旧格式 |
| 风险 | sink failure 改变行为；事件重复/未闭合；并发 sequence 冲突；敏感 payload 泄漏 |
| 验证方式 | direct kernel 在旧 observer 与 composite observer 下的 messages/callback parity；v1/v2 golden 语义映射；redaction；sink fault isolation；resume sequence |
| 退出条件 | Agent 事件可关联 run/task/agent，根事件 actor 为 null；legacy consumers 不变；Collector health 可报告 incomplete |

### 11.3 Phase 9.2.3 — Budget

| 项目 | 内容 |
|---|---|
| 目标 | 建立唯一 hierarchical BudgetManager、原子 reservation、统一 deadline 和 child handles |
| 未来修改范围 | 新 budget manager/ledger store 模块；managed model/tool wrapper；Provider attempt hook；现有 maxSteps 和 callback 保持 |
| 风险 | off-by-one；usage double count；隐藏 Provider retry；ledger 写入失败；timeout 只停止等待；batch tool 部分副作用；resume 重置预算 |
| 验证方式 | fake clock/provider/tool/store；side-effect counter；durable ack 前 dispatch 次数为 0；retry/fallback/agent retry 共享账本；并发不超卖；真正 AbortSignal |
| 退出条件 | 所有 managed physical dispatch 和 tool side effect 都在持久化 reserve 成功后发生；resume 复用同一根 ledger；旧 direct kernel 行为不变 |

注意：当前 CLI/TTY 没有传 maxSteps，而 runAgentTurn() 在 maxSteps 未定义时无界。此阶段不得静默给默认路径新增有限上限；默认值变化需要独立 feature flag、文档和发布决策。

### 11.4 Phase 9.2.4 — Scoped Tool Registry

| 项目 | 内容 |
|---|---|
| 目标 | 提供 deny-by-default 的 role/assignment scope，保证 Provider-visible schema 与 execution 是同一最小权限集合 |
| 未来修改范围 | 新 scoped registry/factory、role policy、tool policy trace 和 contract tests；root ToolRegistry 公共行为暂不删除 |
| 风险 | adapter 已绑定全量 registry；MCP 晚注入；scope/base 生命周期混淆；只过滤 list 或只拦 execute；PermissionManager 被误当 role policy |
| 验证方式 | schema == executable；deny-before-run；role ∩ step policy；Supervisor 危险工具 body 次数为 0；MCP/shared root 生命周期 |
| 退出条件 | scoped tools 在 model construction 前固定；strict-role 下 unknown/MCP default deny；SINGLE legacy-full compatibility parity |

### 11.5 9.2 集成门禁与后续

完成 9.2.1–9.2.4 后，先在离线 SingleAgentMode 中组合 AgentRuntime，执行 Compatibility Matrix。该集成门禁负责验证 direct/facade parity、AgentRunResult.traceIncomplete、RuntimeContextFactory 接线、根 BudgetLedger 注入，以及“先 scope 后 model session”的真实构造顺序。只有结果完全一致，才在后续小变更中将默认 CLI/TTY composition root 切到 Runtime facade。

Phase 9.3 再新增 ProductionExecutorAgent：

~~~text
MultiAgentOrchestrator
  -> existing ExecutorAgent injection point
  -> ProductionExecutorAgent
  -> AgentRuntime(managed mode, EXECUTOR identity)
  -> runAgentTurn()
~~~

此顺序保证真实 Executor 第一次上线时已经具备身份、统一 Trace、硬预算和执行前工具隔离，而不是先产生副作用再由 Reviewer 发现越权。

## 12. Risks

| 等级 | 风险 | 后果 | 缓解 / 门禁 |
|---|---|---|---|
| P0 | 只过滤 tools.list() 或只拦 tools.execute() | 模型看见危险工具，或伪造名称绕过；Supervisor 可产生副作用 | 同一 immutable predicate 同时驱动 Provider schema 和 execute；deny-before-run contract test |
| P0 | 将 PlanStep.allowedTools 当成授权 | Supervisor 可在计划中自我提权 | strict role 只允许 role ceiling ∩ trusted policy ∩ 可选 assignment；assignment 缺失按角色规则处理，explicit deny 优先 |
| P0 | Provider retry × Router fallback × Agent retry | 请求数、Token、Cost 与超时乘法爆炸 | maxProviderAttempts；每次 physical dispatch 原子 reserve；共享根 ledger |
| P0 | Tool budget 在执行后检查 | 危险副作用已发生才发现超额 | 每个调用在 tool body 前 scope/budget/permission preflight |
| P1 | Provider adapter 预绑定 base registry | 执行被收窄但模型仍收到全量 schema | 先 scope 后 modelFactory；legacy adapter 不声明 strict isolation |
| P1 | fallback target 与当前 context/tool/thinking 协议不兼容 | 中途切换后消息损坏、压缩阈值错误或工具结果无法映射 | 启动时固定兼容 fallback chain；不兼容时结束 attempt 后重启，不热切换 |
| P1 | 把 PermissionManager 当角色隔离 | cwd read/write 或部分命令可被既有批准放行 | role scope 是第一道硬门；用户批准不能扩权 |
| P1 | Trace sink 被当作状态/预算事实源 | sink 故障导致行为变化或预算丢失 | telemetry fault isolation；独立 BudgetLedger/StateStore；traceIncomplete |
| P1 | 未知 Provider usage 记为 0 | 虚假预算合规和错误 benchmark 结论 | 保守估算 + estimated；accounting quality 明示 |
| P1 | Timeout 只用 Promise.race | Provider/tool/shell 仍在后台产生成本或副作用 | 单一 AbortSignal 贯穿 transports/tools/MCP，并验证真实取消 |
| P1 | resume 重置 budget/sequence 或重放 mutation | 超预算、重复写文件/命令、副作用不可追溯 | 持久化 ledger/reservations/lastSequence；operation ID 与 idempotency/reconciliation |
| P1 | 并发 Executor 超卖预算或打乱 sequence | 限额失效、Trace 不可重放 | 原子父子 reservation；Collector 串行分配 run sequence |
| P1 | scoped registry 复制 disposer | 双重关闭 MCP，影响其他 Agent | root 独占生命周期；scope 无 disposer |
| P1 | strict-role scope 在 MCP hydration 前创建 | model-visible 与 executable catalog 漂移 | catalog-ready barrier；固定 version/hash；strict-role 中未知工具默认拒绝，SINGLE legacy-full 保持原行为 |
| P2 | AgentIdentity.model 保存 actual target | fallback 后身份失真、分析混乱 | identity 只存 logical binding；actual target 按 attempt 记录 |
| P2 | turn_index 被解释成用户 turn | 指标和预算错误 | 明确 turn_id、agentSteps 与 provider attempts 三种计数 |
| P2 | Runtime 自动保存 Session | 与 TTY 增量/压缩保存重复，破坏 resume | Phase 9.2 保持 caller ownership |
| P2 | Runtime 将异常转为普通 result | CLI/TTY catch 和退出行为变化 | 清理后重抛原错误；failure event 是旁路记录 |
| P2 | MockExecutor 被直接升级为生产 Executor | 直接 fs 访问绕过 scope/trace/budget | 保留 mock；新增 ProductionExecutorAgent 经 AgentRuntime |

最大组合风险不是某个单独 interface，而是“看起来已接入 Runtime，实际只覆盖外层逻辑调用”：Provider 内部 retry、预绑定工具 schema、TTY local shortcut、compact/collapse 请求和恢复后的未决副作用都可能绕过表层 wrapper。实现验收必须验证真实 dispatch/execute 边界，而不能只验证 TypeScript 类型或最终计数。

本规范的推荐最小路径是：先建立不可变 Identity/Context，再以 dual-write 统一 Trace，然后在每个物理副作用前接入 Budget reservation，最后让 role-scoped tools 同时成为模型可见集合与执行集合。完成这些 Foundation 后，AgentRuntime 才能安全地承载 Phase 9.3 的真实 Supervisor–Executor，而不破坏 Phase 8 的 Single Agent Runtime。
