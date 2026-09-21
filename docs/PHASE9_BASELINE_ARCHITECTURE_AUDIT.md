# MiniCode Baseline Architecture Audit

> Audit date: 2026-09-19 (Asia/Shanghai)
> Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d` (`study/phase-8-real-agent-e2e`)
> Audit mode: static, read-only source inspection. No build, test, provider request, MCP connection, Docker command, dependency installation, or source-code change was performed.
> Scope note: the requested `tests/` directory does not exist; the repository uses `test/`. The existing `evals/` directory was also inspected because it is material to the requested benchmark audit.

## 1. 项目概览

### 1.1 技术栈与仓库形态

MiniCode 是一个 Node.js + TypeScript ESM 的终端 coding agent。核心运行时直接通过 `tsx` 执行 TypeScript 源码，而不是先构建发布产物。

| 项目 | 当前事实 | 代码依据 |
|---|---|---|
| 包 | `mini-code@0.1.0`，`private: true`，ESM | `package.json:2-5` |
| 运行时依赖 | `diff`、`zod` | `package.json:29-32` |
| 开发依赖 | TypeScript、tsx、ESLint、Node types | `package.json:33-39` |
| TypeScript | ES2022、NodeNext、strict；`rootDir=src`、`outDir=dist` | `tsconfig.json:2-13` |
| CLI 入口 | `bin/minicode` -> `tsx ... src/index.ts` | `package.json:6-8`；`bin/minicode:1-7` |
| 主程序入口 | `main()` | `src/index.ts:36-350` |
| 默认模型模式 | `MINI_CODE_MODEL_MODE ?? 'mock'` | `src/index.ts:39` |
| 默认命令执行后端 | `host`，可显式切到 `docker` | `src/execution/index.ts:7-25` |

静态文件计数（未执行生成器）：`src/` 108 个文件、`scripts/` 17 个文件、`test/` 36 个文件（其中 35 个 `*.test.ts` 和 1 个 runner）、`config/` 2 个示例、`docs/` 原有 3 个静态站点文件、`evals/` 49 个 fixture/baseline/golden 文件。

### 1.2 目录职责

| 目录/文件 | 当前职责 |
|---|---|
| `src/index.ts`、`src/tty-app.ts` | CLI 启动、TTY/非 TTY 输入、UI 回调、session 保存 |
| `src/agent-loop.ts` | 单 Agent 的 model -> tool -> model 主循环 |
| `src/types.ts` | `ChatMessage`、`AgentStep`、`ModelAdapter` 等核心协议 |
| `src/real-agent/`、`src/anthropic-adapter.ts` | Anthropic/OpenAI 协议转换、HTTP/SSE、重试、usage 归一化 |
| `src/tool.ts`、`src/tools/` | Tool contract、registry、12 个内置工具 |
| `src/mcp.ts` | stdio/streamable-HTTP MCP client 及 MCP-to-Tool bridge |
| `src/session.ts` | 单 Agent 会话 JSONL、resume/fork/compact/collapse 元数据 |
| `src/memory.ts`、`src/skills.ts` | 指令型 memory 与 Skill discovery/loading |
| `src/compact/` | token 估算后的 micro/snip/auto/context-collapse 流程 |
| `src/execution/` | host/docker command executor 抽象与 sandbox trace |
| `src/multi-agent/` | 实验性的 Planner/Executor/Reviewer/Orchestrator 状态机 |
| `src/evaluation/`、`scripts/evaluate-*.ts` | mock harness、sandbox、multi-agent、planner-live、agent-live 实验 |
| `evals/` | baseline、golden trajectory、18 个 planner-live cases |

### 1.3 构建、运行和测试方式

#### 构建/检查

- `npm run check` 运行 `tsc --noEmit`，只检查 `tsconfig.json` 中的 `src/**/*.ts`；它不是构建命令。
- 仓库没有 `build` script。`outDir=dist` 虽已配置，但默认工作流不生成 `dist`。
- `npm run lint` 检查 `src scripts test`。
- 本地安装入口为 `npm run install-local`，调用 `src/install.ts`。

#### 运行

- 开发：`npm run dev` -> `tsx src/index.ts`。
- launcher：`minicode` -> `bin/minicode` -> 本地 `tsx` -> `src/index.ts`。
- 模式：
  - `mock`：默认，`MockModelAdapter`；
  - `real`：读取 `config/real-agent.example.json` 或 `MINI_CODE_REAL_CONFIG` 指定文件；
  - `legacy-anthropic`：读取 `~/.mini-code/settings.json`、Claude 兼容配置和环境变量。

#### 测试

- `npm test` -> `node test/run-tests.mjs`。
- runner 枚举 `test/*.test.ts`，然后执行 `node --import tsx --test ...`（`test/run-tests.mjs:6-23`）。
- 静态扫描发现 35 个测试文件、415 个 `test(...)`/`it(...)` 声明；因本次只读限制，未运行，本文不声称它们通过。

### 1.4 当前架构图

```mermaid
flowchart TD
    U[User] --> CLI[src/index.ts]
    CLI -->|TTY| TTY[src/tty-app.ts]
    CLI -->|stdin line mode| LINE[readline loop]
    TTY --> PROMPT[buildSystemPrompt]
    LINE --> PROMPT
    PROMPT --> MEM[Memory instructions]
    PROMPT --> SKSUM[Skill summaries]
    PROMPT --> MCPSUM[MCP summaries]
    TTY --> LOOP[runAgentTurn]
    LINE --> LOOP
    LOOP --> MODEL[ModelAdapter.next]
    MODEL --> MOCK[MockModelAdapter]
    MODEL --> LEGACY[Legacy Anthropic adapter]
    MODEL --> REAL[Real adapters: Anthropic / OpenAI Chat / OpenAI Responses]
    REAL --> STEP[AgentStep]
    LEGACY --> STEP
    MOCK --> STEP
    STEP -->|tool_calls| REG[ToolRegistry.execute]
    REG --> BUILTIN[12 built-in tools]
    REG --> MCP[MCP-backed dynamic tools]
    REG --> EXEC[Host/Docker CommandExecutor]
    BUILTIN --> RESULT[ToolResult]
    MCP --> RESULT
    EXEC --> RESULT
    RESULT --> LOOP
    STEP -->|assistant/final| OUT[Terminal output]
    TTY --> SESSION[Session JSONL]
    LOOP -. observer only when injected .-> TRACE[Harness trace recorder]

    ES[scripts/evaluate/debug] --> MA[MultiAgentOrchestrator]
    MA --> PLANNER[Mock or Live Planner]
    MA --> MEXEC[Mock/Scripted Executor]
    MA --> REVIEW[RuleBasedReviewer]
    MA --> MSTATE[MultiAgentStateStore]
    MA -. not wired into default CLI .-> CLI
```

结论：产品主链路仍是单 Agent loop；多 Agent 已有可运行的实验骨架，但没有接入默认 CLI，且 Executor 不是基于真实 `runAgentTurn` 的生产 Agent。

## 2. Agent Loop 分析

### 2.1 定位

| 问题 | 文件路径与代码位置 | 核心符号 |
|---|---|---|
| 主循环 | `src/agent-loop.ts:117-715` | `runAgentTurn()` |
| TTY 用户输入 | `src/tty-app.ts:1478-1713` | `handleInput()` 内追加 user message 并调用 `runAgentTurn()` |
| 非 TTY 用户输入 | `src/index.ts:212-334` | `for await (const rawInput of rl)` |
| 模型调用 | `src/agent-loop.ts:321-358` | `args.model.next(modelMessages, modelOptions)` |
| Tool 执行 | `src/agent-loop.ts:537-666` | `args.tools.execute(...)` |
| Tool 参数校验 | `src/tool.ts:98-127` | `ToolRegistry.execute()` + `schema.safeParse()` |
| Tool result 回灌 | `src/agent-loop.ts:596-659` | 构造 `tool_result`，与 `assistant_tool_call` 一同追加到 messages |
| 终止 | `src/agent-loop.ts:360-534, 668-715` | assistant final、await_user、empty fallback、max_steps |

### 2.2 用户输入如何进入 Agent

TTY 路径：

1. `runTtyApp()` 建立屏幕状态和权限回调（`src/tty-app.ts:1757-1807`）。
2. 普通文本先刷新 system prompt，再 `args.messages.push({ role: 'user', content: input })`（`src/tty-app.ts:1478-1480`）。
3. `runAgentTurn()` 接收同一个 `messages`、`ModelAdapter`、`ToolRegistry`、权限、context state 和 UI callbacks（`src/tty-app.ts:1494-1709`）。
4. 返回的新 messages 被复制回 `args.messages`，随后保存 session（`src/tty-app.ts:1710-1713`）。

非 TTY 路径相同，但由 `readline` 提供输入；在 `src/index.ts:299-312` 追加 user message 并调用 `runAgentTurn()`。非 TTY 路径不保存 session，也没有默认 trace observer。

### 2.3 每一步的执行流程

`runAgentTurn()` 的核心流程是：

1. 初始化重试计数、工具错误计数、tool-result replacement state 和 context-collapse state（`src/agent-loop.ts:138-165`）。
2. 进入 step loop：`maxSteps` 未传时没有默认上限（`src/agent-loop.ts:188-190`）。
3. 在模型调用前计算 context stats，并依次尝试 snip、microcompact、context collapse；首步还可能 auto compact（`src/agent-loop.ts:200-319`）。
4. 发出 `context_prepared`、`model_request`，调用 `ModelAdapter.next()`，再发出带 `duration_ms` 的 `model_response`（`src/agent-loop.ts:321-358`）。
5. 若返回 `assistant`：处理 progress、thinking pause/max-token 恢复、空响应重试或最终回答（`src/agent-loop.ts:360-490`）。
6. 若返回 `tool_calls`：逐个执行 Tool，记录 permission/tool trace，得到 `ToolResult`（`src/agent-loop.ts:537-594`）。当前是顺序执行，不是并发执行。
7. 大结果先落盘/替换，再写入 `assistant_tool_call` 与 `tool_result` messages（`src/agent-loop.ts:596-666`；`src/utils/tool-result-storage.ts:94-195`）。
8. 若 Tool 设置 `awaitUser`，回合以 `await_user` 结束；否则下一次 step 把新 messages 再传给模型（`src/agent-loop.ts:668-690`）。

### 2.4 当前代码对应的时序图

```mermaid
sequenceDiagram
    actor User
    participant UI as index.ts / tty-app.ts
    participant Agent as runAgentTurn
    participant LLM as ModelAdapter
    participant Tools as ToolRegistry
    participant Tool as Built-in or MCP Tool

    User->>UI: 输入任务
    UI->>UI: 刷新 system prompt，追加 user message
    UI->>Agent: runAgentTurn(messages, model, tools, ...)
    Agent->>Agent: context stats / compact / collapse
    Agent->>LLM: next(modelMessages)
    LLM-->>Agent: AgentStep{type: tool_calls, calls[]}
    loop 每个 tool call（当前串行）
        Agent->>Tools: execute(toolName, input, context)
        Tools->>Tools: 查找工具 + Zod 校验
        Tools->>Tool: run(parsedInput, context)
        Tool-->>Tools: ToolResult{ok, output, ...}
        Tools-->>Agent: ToolResult
    end
    Agent->>Agent: 追加 assistant_tool_call + tool_result
    Agent->>LLM: next(messages with tool results)
    LLM-->>Agent: AgentStep{type: assistant, content, kind}
    Agent-->>UI: final ChatMessage[] + callbacks
    UI-->>User: Final
```

对应用户要求的线性表达为：

```text
User
  -> index.ts / tty-app.ts
  -> runAgentTurn
  -> ModelAdapter.next
  -> AgentStep.tool_calls
  -> ToolRegistry.execute -> ToolDefinition.run
  -> ToolResult -> ChatMessage.tool_result
  -> ModelAdapter.next
  -> AgentStep.assistant
  -> Final
```

### 2.5 Tool Call 如何产生

Tool schema 由 adapter 随模型请求发送。不同协议分别转换：

- Anthropic schema：`src/real-agent/adapters.ts:148-154`；
- OpenAI Chat schema：`src/real-agent/adapters.ts:156-165`；
- OpenAI Responses schema：`src/real-agent/adapters.ts:167-174`。

Provider 响应再被转换成统一 `ToolCall { id, toolName, input }`：

- Anthropic `tool_use`：`src/real-agent/adapters.ts:290-314`；
- OpenAI Chat `message.tool_calls`：`src/real-agent/adapters.ts:378-404`；
- OpenAI Responses `function_call`：`src/real-agent/adapters.ts:613-650`。

因此 Tool Call 是模型原生 structured tool calling 的统一化结果，不是 Agent loop 从文本中正则解析出来的。

### 2.6 Agent 如何判断结束

| 情况 | 终止原因/行为 | 代码位置 |
|---|---|---|
| 非空 `assistant` final | `assistant_final` | `src/agent-loop.ts:461-489` |
| `tool_calls` 类型但无 calls、同时有普通 content | `assistant_content_without_tools` | `src/agent-loop.ts:519-534` |
| Tool 请求用户输入 | `await_user` | `src/agent-loop.ts:668-688` |
| 多次空响应后兜底 | `empty_assistant_fallback` | `src/agent-loop.ts:412-458` |
| 达到调用方传入的 `maxSteps` | `max_steps` | `src/agent-loop.ts:692-715` |
| Provider/未捕获错误 | 抛给 UI；UI 写入“请求失败”assistant message | `src/index.ts:313-323`；`src/tty-app.ts:1714-1723` |

主要风险：默认 CLI 没有给 `runAgentTurn()` 传 `maxSteps`，所以工具循环没有全局步数上限。实验 runner 才显式传入上限。这应在未来 Runtime budget 层统一处理。

## 3. Model 调用分析

### 3.1 当前抽象判断

结论是 **B：已经存在抽象层，但只是“Agent-facing adapter”级别的部分抽象，还不是完整的多 Provider 层**。

现有统一接口：

```ts
export interface ModelAdapter {
  next(messages: ChatMessage[], options?: ModelRequestOptions): Promise<AgentStep>
}
```

位置：`src/types.ts:88-94`。

这使 `runAgentTurn()` 不依赖具体 HTTP 协议，mock、Anthropic、OpenAI 都能替换；所以模型调用并非与 Agent 主循环强耦合。但配置解析、provider 实例化、tool schema 转换、HTTP transport、重试、usage 解析仍混在具体 adapter 或 `src/index.ts` 中，且主 Agent 与 live planner 各有一套不兼容的模型接口。

### 3.2 模型初始化和 Provider 调用位置

| 模块 | 位置 | 说明 |
|---|---|---|
| 模式选择 | `src/index.ts:39, 73-95` | `mock` / `real` / `legacy-anthropic` |
| 主 Agent 实例化 | `src/index.ts:110-115` | 三元分支直接 new/factory |
| real config | `src/real-agent/config.ts:3-50, 80-143` | 单个 protocol/base URL/key/model |
| real adapter factory | `src/real-agent/adapters.ts:654-667` | protocol switch；`auto` 实际默认 Anthropic Messages |
| Anthropic Messages | `src/real-agent/adapters.ts:254-316` | `/v1/messages` |
| OpenAI Chat Completions | `src/real-agent/adapters.ts:348-442` | `/v1/chat/completions`，支持 SSE |
| OpenAI Responses | `src/real-agent/adapters.ts:585-652` | `/v1/responses` |
| legacy Anthropic | `src/anthropic-adapter.ts:304-374` | 独立、重复的一套实现 |
| mock | `src/mock-model.ts:24-178` | 基于 slash-like input 的确定性响应 |
| live planner 接口 | `src/multi-agent/live-planner/types.ts:12-47` | 独立的 `PlannerModelAdapter.generatePlan()` |
| live planner provider | `src/multi-agent/live-planner/anthropic-compatible-adapter.ts:71-147` | 仅 Anthropic-compatible/fake |

`config/real-agent.example.json:1-11` 可选择协议和一个模型。DeepSeek/Grok 若提供兼容的 OpenAI Chat endpoint，可以通过 base URL + model + `openai-chat-completions` 协议接入，但代码中没有 `DeepSeekProvider`、`GrokProvider`、能力声明、provider registry 或路由策略。

### 3.3 Prompt 构造位置

- 主 system prompt：`buildSystemPrompt()`，`src/prompt.ts:5-98`。
- 注入内容：基础 agent 行为、权限摘要、Skill 摘要、MCP server 摘要、Memory 指令。
- TTY 每个普通用户回合前刷新：`src/tty-app.ts:1478`；非 TTY 同样刷新：`src/index.ts:299`。
- Planner prompt 独立版本化：`PLANNER_SYSTEM_PROMPT`、JSON schema、prompt hash 位于 `src/multi-agent/prompts/planner-v1.ts:3-74`。

### 3.4 Message 管理位置

- Canonical message union：`src/types.ts:23-55`。
- 主进程初始化 system message：`src/index.ts:144-152`。
- 回合内消息编排：`src/agent-loop.ts`。
- TTY 持有可变 messages 数组并保存：`src/tty-app.ts:1478-1713`。
- 持久化/恢复：`src/session.ts`。
- Provider-specific message mapping：`src/anthropic-adapter.ts:234-301`、`src/real-agent/adapters.ts:234-251, 318-345` 及 OpenAI Responses 对应转换函数。

### 3.5 已有抽象的扩展方式和缺口

当前新增一个协议 adapter 的做法是：实现 `ModelAdapter`，在 `createRealAgentAdapter()` 和 config protocol union 中增加分支。该方式能工作，但存在以下结构性缺口：

1. `ModelAdapter` 只有 `next()`，没有 provider/model identity、capabilities、health、pricing、retry policy、cancellation 或统一 metadata。
2. adapter 构造时直接接收 `ToolRegistry`，模型传输层与 Tool 层存在反向依赖。
3. 主 Agent 的 `ModelAdapter` 与 planner 的 `PlannerModelAdapter` 重复且不兼容。
4. legacy Anthropic 与 real Anthropic 存在转换、重试和 usage 归一化重复。
5. provider 选择在 `src/index.ts` 和 benchmark 内硬编码，没有 `ModelRouter`。
6. 当前 config 一次只解析一个 active real model；planner-live 虽支持 provider/model 列表，但没有复用到主 Agent。
7. `auto` 不是 capability negotiation，而是固定选择 Anthropic Messages。

未来应保留 `AgentStep` 作为 Agent-facing canonical response，并在其下增加统一 `BaseModelProvider`；详细设计见第二份文档。

## 4. Tool 系统分析

### 4.1 Framework 核心

| 能力 | 位置 | 当前实现 |
|---|---|---|
| Tool contract | `src/tool.ts:7-36` | `ToolContext`、`ToolResult`、`ToolDefinition<TInput>` |
| 注册 | `src/tools/index.ts:42-66` | `createDefaultToolRegistry()` 注册内置工具和 Skill metadata |
| 动态 MCP 注册 | `src/tools/index.ts:68-80` | `hydrateMcpTools()` 调用 `createMcpBackedTools()` 后 `addTools()` |
| schema | 每个 `src/tools/*.ts` | 同时维护 provider-facing JSON Schema 和 runtime Zod schema |
| 查找/执行 | `src/tool.ts:94-127` | 按 name 查找、Zod `safeParse`、捕获异常并转成失败结果 |
| Agent 调用入口 | `src/agent-loop.ts:543-569` | `ToolRegistry.execute()` |
| 返回格式 | `src/tool.ts:23-28` | `{ ok, output, backgroundTask?, awaitUser? }` |
| 清理 | `src/tool.ts:129-131` | registry disposers；主要用于关闭 MCP clients |

### 4.2 当前内置 Tool

| Tool | 文件 | 功能 |
|---|---|---|
| `ask_user` | `src/tools/ask-user.ts` | 返回问题并设置 `awaitUser`，结束当前回合等待用户 |
| `list_files` | `src/tools/list-files.ts` | 列出 workspace 相对目录，最多 200 项 |
| `grep_files` | `src/tools/grep-files.ts` | 通过 `rg` 搜索文件文本 |
| `read_file` | `src/tools/read-file.ts` | 分块读取 UTF-8 文本，带 offset/limit/truncated header |
| `write_file` | `src/tools/write-file.ts` | review-before-write 写文件 |
| `modify_file` | `src/tools/modify-file.ts` | review-before-write 整体替换文件 |
| `edit_file` | `src/tools/edit-file.ts` | exact-text 单次/全量替换 |
| `patch_file` | `src/tools/patch-file.ts` | 一次执行多组 exact-text replacements |
| `run_command` | `src/tools/run-command.ts` | allowlist/policy/permission 后交给 host 或 Docker executor |
| `load_skill` | `src/tools/load-skill.ts` | 按名称加载完整 `SKILL.md` |
| `web_fetch` | `src/tools/web-fetch.ts` | HTTP(S) 页面抓取和文本提取 |
| `web_search` | `src/tools/web-search.ts` | DuckDuckGo Lite 搜索，支持域名过滤 |

此外还有动态工具：

- 每个 MCP tool 被包装为 `mcp__<server>__<tool>`（`src/mcp.ts:1061-1076`）。
- server 实际发布 resource/prompt 时，条件注册 `list_mcp_resources`、`read_mcp_resource`、`list_mcp_prompts`、`get_mcp_prompt`（`src/mcp.ts:1110-1267`）。

### 4.3 Tool Result 如何返回模型

1. Tool 返回 `ToolResult`，不抛出业务错误；unknown/schema/exception 也统一为 `ok:false` + string output（`src/tool.ts:103-126`）。
2. Agent loop 将其变成 `{ role:'tool_result', toolUseId, toolName, content, isError }`（`src/agent-loop.ts:596-602`）。
3. 单结果超过 50,000 chars 或同批可见结果超过 200,000 chars 时，完整输出写到 `~/.mini-code/tool-results/<process-session>/`，上下文只保留 2,000-char preview 和路径（`src/utils/tool-result-storage.ts:7-13, 46-59, 142-195, 198-291`）。
4. Provider adapter 再把 canonical `tool_result` 转换成各自 API 格式。

### 4.4 Supervisor / Executor 复用建议

可直接复用：`ToolDefinition`、`ToolRegistry`、Zod 校验、`PermissionManager`、workspace path guard、file review、`CommandExecutor`、MCP bridge、tool-result storage。

需要抽象/加固：

- 为每个 Executor 创建 `ScopedToolRegistry`/只读 view，在执行前强制 `allowedTools`；当前实验 Reviewer 是执行后才检查 `result.toolCalls`，不能作为生产安全边界。
- 把 run/task/agent/step identity 注入 `ToolContext`，使 trace 和预算可关联。
- Tool capability 加上 `readOnly`、`mutating`、`network`、`interactive`、`parallelSafe`、`requiredPermission` 等 metadata。
- Supervisor 默认只获得 delegation/state/review 类工具，不应直接继承全部写文件和 shell 权限。
- MCP client 连接池由 Runtime 统一持有；各 Agent 获得 scoped handle，不重复启动 server。
- MCP dynamic tool 当前使用 `z.unknown()`（`src/mcp.ts:1065-1074`），本地不会执行远端 JSON Schema 校验；生产化时应把 MCP schema 编译为统一 validator 或明确由 server 校验。

## 5. State / Session 分析

### 5.1 单 Agent Session

`src/session.ts` 将每个项目的 session 保存为：

```text
~/.mini-code/projects/<sanitized-cwd>/<sessionId>.jsonl
```

依据：`src/config.ts:36-44` 和 `src/session.ts:49-59`。

事件包含 `uuid`、timestamp、sessionId、cwd、parentUuid，以及 message/compact/snip/context-collapse metadata（`src/session.ts:22-47`）。`saveSession()` 只保存 system message 之后的内容并避免重复 UUID（`src/session.ts:218-250`）；resume 时从最近 compact boundary 后重建 active messages（`src/session.ts:368-403`）。还支持 list、rename、fork、30 天清理和 transcript 恢复。

这是一种会话日志，不是完整 runtime checkpoint：它不保存 provider 实例、权限 turn、MCP process、后台命令、retry counter、未完成 Tool、预算或统一 trace cursor。

### 5.2 回合内 Agent/Context State

| State | 保存位置 | 持久性 |
|---|---|---|
| `ChatMessage[]` | `src/index.ts` / `src/tty-app.ts` / `runAgentTurn()` | TTY 回合结束后写 session |
| `ContentReplacementState` | `src/utils/tool-result-storage.ts:15-18` | 进程内；完整大结果另行落盘 |
| `ContextCollapseState` | `src/compact/context-collapse.ts` | TTY 将 committed spans 写 session，可恢复 |
| retry/tool error counters | `src/agent-loop.ts:141-145` | 单回合内 |
| permissions | `PermissionManager` | 配置持久化与 turn 内决策混合；不是任务 checkpoint |

### 5.3 已有 Multi-Agent State

实验模块已有 `MultiAgentRunState`（`src/multi-agent/types.ts:119-137`），包含：

- `runId`、objective、status；
- current plan + plan history；
- step results/current step；
- planner/executor/tool/replan counters；
- budgets、timestamps、可选 git commit、termination reason。

`MultiAgentStateStore` 将每次 run 保存到：

```text
<outputDir>/multi-agent-runs/<runId>/
  state.json
  plan-current.json
  plan-history.jsonl
  step-results.jsonl
  trace.jsonl
  artifacts/
```

依据：`src/multi-agent/state-store.ts:20-30`。`state.json` 和 current plan 采用 temp + rename 原子替换（`src/multi-agent/state-store.ts:95-100`）；orchestrator 可按 run ID 或 state path resume，并把执行中的 step 标为 interrupted（`src/multi-agent/orchestrator.ts:75-85`；`src/multi-agent/state-store.ts:67-92, 102-129`）。

### 5.4 能力结论

| 能力 | 单 Agent 产品链 | Multi-Agent 实验链 | 结论 |
|---|---|---|---|
| checkpoint | 会话消息级，非运行时 checkpoint | 有 state/plan/result checkpoint | 部分支持 |
| resume | TTY 支持 session resume/fork | 支持 run resume + interrupted recovery | 支持，但两套系统割裂 |
| multi-agent state sharing | 无 | 单 orchestrator 内共享一个可变 state，Executor 只拿依赖摘要 | 不支持并发/跨进程共享 |
| schema version | session event 无整体 migration contract | `MULTI_AGENT_SCHEMA_VERSION='1.0'` | 部分支持 |
| locking/version conflict | 无 | 无 revision/CAS/lease | 不支持并发写 |
| provenance | session 有 cwd/time | state 类型有 `gitCommit?`，初始化未赋值 | 不完整 |

当前 scheduler 总是选择 `readySteps[0]`，即使 step 标记 `parallelizable` 也串行执行（`src/multi-agent/scheduler.ts:39-48`）。此外，artifact count/bytes 虽定义在 budgets 中，但 `isBudgetExceeded()` 没有检查它们（对比 `src/multi-agent/types.ts:108-117` 与 `src/multi-agent/orchestrator.ts:371-379`）。

未来 `SharedAgentState` 最适合从 `MultiAgentRunState` 演进，并在 `src/state/` 中统一单/多 Agent state、schema migration、agent-local message refs、artifact refs、routing decisions 和乐观并发版本；不应再创建第三套不兼容存储。

## 6. Memory / Skill / MCP 分析

### 6.1 Memory

这里的 Memory 是“分层指令文件”，不是向量库、长期学习或 episodic memory。

**文件位置与 discovery：**

- 全局：`~/.mini-code/MINI.md` 或兼容 `CLAUDE.md`，以及全局 `rules/*.md`；
- 从文件系统根/scan root 到 cwd 的每层候选：`MINI.md`、`MINI.local.md`、`.mini-code/MINI.md`、`CLAUDE.md`、`CLAUDE.local.md`、`.claude/CLAUDE.md`；
- 每层 `.mini-code/rules/*.md`；
- 支持安全的相对 `@file` include、循环检测、内容 hash 去重。

代码：`src/memory.ts:21-30, 64-127, 130-188`。

**加载与注入：** `loadMemory()` 每文件最多 8,000 chars、总计 20,000 chars（`src/memory.ts:18-19, 234-252`），`buildSystemPrompt()` 将其追加到 system prompt（`src/prompt.ts:92-95`）。每个普通用户回合会刷新 system prompt，因此文件变化可在下一回合反映。

**当前状态：** 有确定性 instruction memory；没有检索索引、write-back、memory importance、agent-specific visibility 或共享 memory transaction。

### 6.2 Skill

**定义：** 一个目录中的 `SKILL.md`，可带简单 frontmatter `description`（`src/skills.ts:28-92`）。

**Discovery 优先级：**

1. `<cwd>/.mini-code/skills`；
2. `<cwd>/.claude/skills`；
3. `~/.mini-code/skills`；
4. `~/.claude/skills`。

位置：`src/skills.ts:94-117`。同名 Skill 由高优先级来源先占（`src/skills.ts:197-218`）。

**Loading：** 启动时只 discovery summary，保存在 ToolRegistry metadata 并注入 system prompt；模型调用 `load_skill` 后才读取完整 `SKILL.md`（`src/tools/index.ts:42-65`；`src/tools/load-skill.ts:9-45`；`src/skills.ts:220-247`）。路径 realpath 校验阻止 skill symlink/path escape（`src/skills.ts:149-162`）。

### 6.3 MCP

**Client：**

- `StdioMcpClient`：Content-Length/newline-JSON framing，初始化、tool/resource/prompt 方法（`src/mcp.ts:385-787`）；
- `StreamableHttpMcpClient`：远端 streamable HTTP（`src/mcp.ts:788-974`）；
- 统一内部 `McpClientLike`（`src/mcp.ts:329-340`）。

**Server：** 产品代码没有通用的 MiniCode MCP server；`scripts/test-mcp-server.ts` 是测试/acceptance fixture。

**Tool bridge：** `createMcpBackedTools()` 连接 server、发现 capabilities、包装工具并返回 disposer（`src/mcp.ts:976-1276`）。配置合并来源为 Claude settings、全局 MCP、项目 `.mcp.json`、MiniCode settings（`src/config.ts:173-187`）。

### 6.4 接入 Supervisor-Executor 的方式

- Memory：Supervisor 获取任务规则和全局约束；Executor 只获取任务相关的只读 snapshot/摘要，避免每个 agent 隐式读取不同版本。
- Skill：由 Runtime discovery 一次，Supervisor 可选择 workflow，Executor 使用显式 `skillId + contentHash + loaded content ref`；trace 记录选择和版本。
- MCP：Runtime 维护连接池，Model/Agent 不直接拥有 client；按 Agent role 和 step policy 生成 scoped tool view。
- Planner/Supervisor 默认不能执行 MCP side effects；只应看 capability descriptors 或显式允许的只读 MCP tools。
- Shared state 只传 artifact/resource references 和受控摘要，不把其他 Agent 的完整 prompt/tool transcript 无界复制进去。

## 7. Trace / Logging 分析

### 7.1 当前已有三套 trace 形态

1. **Agent harness trace**：`AgentLoopObserver` + `HarnessTraceRecorder`，写 `trace.jsonl`、summary 和 snapshots（`src/debug/harness-trace.ts:68-108, 204-410`）。
2. **Multi-Agent trace**：`MultiAgentStateStore.appendTrace()` 写另一种 JSONL（`src/multi-agent/state-store.ts:56-65`）。
3. **Live planner trace**：`PlannerTraceEvent` 记录 provider/model/request/latency/tokens，但由 benchmark 收集，类型和 envelope 又不同（`src/multi-agent/live-planner/types.ts:138-166`）。

它们目前没有共同 event envelope。尤其是默认 CLI 没有向 `runAgentTurn()` 传 observer（`src/tty-app.ts:1494-1709`），所以丰富的 execution trace 主要存在于 debug/evaluation，而不是正常用户运行。

### 7.2 能记录的信息

- Agent loop：turn start、context preparation、compaction、model request/response、tool start/completion/failure、permission、message update、termination。
- `model_response` 有 `duration_ms`；tool event 有 `duration_ms`（`src/agent-loop.ts:330-358, 543-594`）。
- summary/full 两种 message snapshot；full 模式仍做 secret redaction（`src/debug/harness-trace.ts:128-187, 341-409`；`src/debug/trace-redaction.ts`）。
- session JSONL 持久化 user/assistant/thinking/progress/tool call/tool result/history，但不是统一 execution trace。
- Multi-Agent trace 有 plan revision、step、planner/executor/tool/replan counters 和 state transition。
- live planner trace 有 provider/model/request ID、attempt、latency、finish reason、input/output tokens、parse/validation/repair status。

### 7.3 实验字段覆盖矩阵

| 需要字段 | 当前状态 | 证据与缺口 |
|---|---|---|
| `run_id` | 部分已有 | Harness 和 multi-agent 有；normal CLI session ID 不是统一 run ID；planner trace 无 run ID |
| `task_id` | 缺失 | 有 scenario/case/plan/step ID，但无统一 task identity |
| `model` | 部分已有 | Harness event 可有 `model_name`；planner 有 `model_id`；不是所有 event 强制携带 |
| `role` | 部分已有 | message roles 有；没有 `agent_role=supervisor/executor/reviewer` |
| `tool_call` | 已有 | name、call ID、input、开始/结果事件 |
| `tool_result` | 部分已有 | normal trace 默认仅 length/preview/error；session 可有完整或 replacement；缺统一 artifact ref/hash |
| `tokens` | 部分已有 | Provider usage 可进 `AgentStep`/message，planner trace 有；Harness summary 的 `summarizeModelResponse()` 不保留 usage，缺统一聚合 |
| `latency` | 部分已有 | model/tool/live-planner 各自记录；无统一 end-to-end/span hierarchy |
| `success` | 部分已有 | tool `ok`、termination/status 存在；无统一 boolean + failure taxonomy |

### 7.4 当前关键缺口

- normal CLI 无默认 execution recorder；
- 三种 schema 不兼容，字段命名也混用 camelCase/snake_case；
- 无 `task_id`、`agent_id`、`agent_role`、`parent_span_id`、routing decision；
- summary trace 丢失 provider usage，full trace 才可能从 response 中看到；
- 不记录 provider-ready 的完整请求 envelope、capability snapshot、retry/fallback chain；
- model request snapshot 是 canonical messages，不是最终 HTTP payload；
- success/cost/tokens/latency 无统一 run 聚合；
- `MultiAgentRunState.gitCommit?` 存在但没有在初始 state 中赋值；
- trace persistence failure在 Agent loop 中被吞掉以保证行为不受影响，这对产品是合理的，但实验系统还需要显式 `trace_incomplete` 标记。

## 8. 测试与 Benchmark 体系

### 8.1 测试入口

| 类型 | 命令/入口 | 覆盖 |
|---|---|---|
| Type check | `npm run check` | `src/**/*.ts`，不含 scripts/test |
| Lint | `npm run lint` | `src scripts test` |
| Node tests | `npm test` | 35 个 `*.test.ts`，通过 Node test runner + tsx |
| Agent harness debug | `npm run debug:harness` | 离线 model/tool/message/trace 场景 |
| Harness evaluation | `npm run eval:harness` | schema、trajectory、tool/security/compaction/termination metrics |
| Badcase replay | `npm run replay:badcase` | 保存并重放失败用例 |
| Sandbox | `debug:sandbox` / `eval:sandbox` | Docker policy、resource/output/timeout/cleanup |
| Multi-Agent | `debug:multi-agent` / `eval:multi-agent` | mock planner/executor 状态机、retry/replan/checkpoint |
| Live planner | `eval:planner-live` | provider x model x case x repetition 的 planner 输出 |
| Live agent E2E | `eval:agent-live` | real adapter + tools + session + local MCP acceptance workspace |
| Provider probe | `probe:real-agent` | protocol compatibility |

### 8.2 测试层级判断

**单元测试：** memory、skills、session、compact、token estimator、input parser、TUI formatting、trace redaction、tool result storage 等覆盖较多。

**集成测试：** `agent-loop-observer.test.ts`、`anthropic-thinking-roundtrip.test.ts`、`real-agent.test.ts`、`multi-agent.test.ts`、`live-planner.test.ts`、`sandbox-execution.test.ts` 组合多个模块，常使用 fake fetch/model/runner。

**E2E：** `src/evaluation/agent-live.ts` 是显式运行的 live acceptance harness，包含临时 workspace、真实 provider adapter、tools、session resume 和测试 MCP server；它不属于默认 `npm test` 的真实网络 E2E。

**Harness：** 已有 trace recorder、case schema、assertion/failure stage、badcase、replay、golden 和 baseline。`src/evaluation/types.ts:3-191` 定义了较完整的离线评测契约。

### 8.3 当前 Benchmark 资产

- `evals/planner-live/cases/`：18 个 planner cases；
- `evals/multi-agent/golden/`：plan 与 trajectory golden；
- `evals/golden/` 和 `evals/baselines/`：基础 harness 结果；
- planner-live 能输出 JSON、JSONL、CSV、Markdown，并记录 prompt ID/version/hash（`src/evaluation/planner-live.ts:212-260, 387-405`）；
- multi-agent evaluation 提供 retry/replan/budget/checkpoint/security scenarios；
- Agent harness 有 failure stage taxonomy 和 trajectory metrics。

### 8.4 当前不足

1. 没有单一 benchmark manifest/runner；不同脚本的 CLI、schema、output 目录和 trace 不统一。
2. 多 Agent evaluation 明确是 mock 双 Agent（`src/evaluation/multi-agent.ts:234-243`），不能代表真实模型的规划/执行能力。
3. `planner-with-mock-executor` 当前只用 `plan.steps.length > 0` 判定 executable，并未真正执行 mock executor（`src/evaluation/planner-live.ts:331-348`）。
4. planner metrics 中有多项硬编码为 `1` 或 `0`，不是从 trace/assertion 推导（`src/evaluation/planner-live.ts:193, 206-208`）。
5. live-agent case 在没有异常时直接标记 passed，缺少逐 case 的目标断言；`timeoutMs` option 也没有包住整个 case 执行。
6. 无统一成本计算、p50/p95 latency、provider fallback/router 指标、agent-role 分解。
7. 缺少统一 seed、环境 fingerprint、Node/OS/provider capability、git dirty state 和 config hash。
8. 没有 coverage script/阈值；`tsc --noEmit` 又不检查 scripts/test。
9. normal CLI 与 harness runtime 不完全同构，尤其 observer、maxSteps、session 和 budgets 默认值不同。
10. 本次没有运行任何测试，因此当前 baseline 只能说明“资产存在”，不能说明“当前 commit 全部通过”。

## 9. 当前 Multi-Agent 实现评估

### 9.1 已有能力

- `PlannerAgent`、`ExecutorAgent`、`DeterministicReviewer` 接口：`src/multi-agent/types.ts:156-210`；
- DAG plan、allowed tools、success criteria、attempts、optional/parallelizable：`src/multi-agent/types.ts:18-49`；
- plan validator 和 cycle/tool policy：`src/multi-agent/plan-validator.ts`；
- scheduler：`src/multi-agent/scheduler.ts`；
- state machine/orchestrator：`src/multi-agent/orchestrator.ts:23-426`；
- checkpoint/resume/trace：`src/multi-agent/state-store.ts`；
- deterministic Reviewer：`src/multi-agent/reviewer.ts`；
- live planner + output repair + budget：`src/multi-agent/live-planner/`。

### 9.2 距离目标架构的差距

- 没有 `BaseAgent` 和通用 Agent runtime；现有 Planner/Executor 是窄接口。
- 默认 `MockPlannerAgent` / `MockExecutorAgent`，Executor 直接读 `package.json` 或返回 scripted 结果，没有复用 `runAgentTurn()`、ToolRegistry execution 或真实模型。
- Reviewer 是规则检查器，不是独立可选模型 Agent。
- Orchestrator 未接入 `src/index.ts`/TTY。
- 只有 Planner 有 live model adapter，且其 provider interface 与主 Agent 不同。
- scheduler 声明 ready set 但只串行取第一个。
- allowed tool 的核心约束在 reviewer 中事后检查；Executor 调用前没有统一 capability gate。
- multi-agent state/trace 与单 Agent session/harness trace 分离。

因此，后续工作不是从零实现 multi-agent，而是把实验模块升级为产品 Runtime，并统一模型、状态、trace 和 benchmark 边界。

## 10. Multi-Agent 改造建议

### 10.1 推荐新增目录

```text
src/
  model/
    base-model-provider.ts
    types.ts
    provider-registry.ts
    capabilities.ts
    providers/
    protocols/
  agent/
    base-agent.ts
    supervisor-agent.ts
    executor-agent.ts
    reviewer-agent.ts
    prompts/
  runtime/
    agent-orchestrator.ts
    execution-context.ts
    budget-manager.ts
    event-bus.ts
  router/
    model-router.ts
    policies/
  state/
    shared-agent-state.ts
    state-store.ts
    migrations/
  trace/
    events.ts
    recorder.ts
    redaction.ts
  evaluation/
    benchmark/
```

目录名可在实施前统一为单数或复数；重点是边界。迁移期应从现有 `src/multi-agent/`、`src/real-agent/` re-export，避免一次性破坏 imports。

### 10.2 现有模块复用映射

| 目标组件 | 直接复用/演进来源 |
|---|---|
| `BaseModelProvider` | `ModelAdapter`、real adapters、SSE/retry/usage helpers |
| `BaseAgent` | `runAgentTurn()` 的循环和 callback contract |
| `SupervisorAgent` | `PlannerAgent`、`LivePlannerAgent`、plan parser/validator/context builder |
| `ExecutorAgent` | `runAgentTurn()` + scoped `ToolRegistry` + Permission/Execution layers |
| `ReviewerAgent` | `RuleBasedReviewer`；先 deterministic，后可选 model review |
| `AgentOrchestrator` | `MultiAgentOrchestrator` 状态机、scheduler、budgets、retry/replan |
| `SharedAgentState` | `MultiAgentRunState` + session/message/artifact references |
| `ModelRouter` | planner-live provider/model config 的多目标枚举逻辑 |
| Unified trace | `AgentLoopObserver`、Harness recorder、MultiAgent trace、Planner trace |
| Benchmark | `src/evaluation/`、`evals/`、badcase/replay/golden |

### 10.3 必须抽象的边界

1. **Model Layer**：Provider identity/capability/usage/latency/error 统一；Agent 不持有 vendor config。
2. **Agent Layer**：角色与循环分离；所有角色接收显式 execution context。
3. **Tool Policy**：注册、发现与“某个 Agent 当前可执行什么”分离；执行前 gate。
4. **Runtime**：统一 budgets、cancel、retry、checkpoint、resume、parallel scheduling。
5. **State**：canonical persisted state 与 agent-local messages 分离，带 schema/version/CAS。
6. **Trace**：统一 event envelope，贯通 router/provider/agent/tool/state/eval。
7. **Benchmark**：同一 manifest 驱动 mock/live/single/multi-agent 矩阵。

### 10.4 推荐目标关系

```mermaid
flowchart LR
    USER[User Task] --> ORCH[AgentOrchestrator]
    ORCH --> SUP[SupervisorAgent]
    SUP --> PLAN[Validated TaskPlan]
    PLAN --> ORCH
    ORCH --> EX1[ExecutorAgent A]
    ORCH --> EX2[ExecutorAgent B]
    EX1 --> TOOLS[Scoped ToolRegistry]
    EX2 --> TOOLS
    EX1 --> STATE[SharedAgentState]
    EX2 --> STATE
    ORCH --> REV[ReviewerAgent]
    REV --> STATE
    SUP --> ROUTER[ModelRouter]
    EX1 --> ROUTER
    EX2 --> ROUTER
    REV --> ROUTER
    ROUTER --> PROVIDERS[BaseModelProvider implementations]
    ORCH --> TRACE[Unified Trace/Event Bus]
    ROUTER --> TRACE
    TOOLS --> TRACE
    STATE --> TRACE
```

### 10.5 优先级

1. 先统一 model/provider 与 trace contracts，不改变 Agent 行为。
2. 用真实 `runAgentTurn()` 实现 production Executor，并在执行前 enforce scoped tools。
3. 将现有 orchestrator 接到 shared state 和统一 trace，再接 CLI feature flag。
4. 最后加入 Model Router、并行调度和 model Reviewer。
5. 每一阶段以现有 harness/golden 为回归基线，禁止同时重写 provider、loop、state 和 benchmark。

## 审计结论

MiniCode 已具备后续重构所需的大部分“零件”：统一的 Agent-facing `ModelAdapter`、稳定的 `AgentStep`/`ChatMessage`、可扩展 ToolRegistry、MCP bridge、session resume、context management、实验性 multi-agent 状态机、checkpoint 和较丰富的 evaluation 资产。当前主要问题不是功能空白，而是这些零件分散在四条不同运行链路中，接口和 trace/state schema 没有统一。

最小风险路线是：以 `ModelAdapter` 和 `runAgentTurn()` 保持行为兼容，以 `MultiAgentOrchestrator`/`MultiAgentRunState` 为编排与共享状态种子，先建立 `BaseModelProvider + ModelRouter + UnifiedTrace`，再将真实 Executor 接入。这样能够保留现有测试、MCP、Skill、Memory、sandbox 和 session 能力，同时为 Supervisor-Executor、路由实验和可复现实验提供共同基础。
