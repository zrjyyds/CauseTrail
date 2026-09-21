# Phase 9 Multi Model Runtime Design Review

> Review date: 2026-09-19 (Asia/Shanghai)
> Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d`
> Review mode: static, read-only architecture review. No source code, dependency, project structure, Provider request, test execution, or Git commit is included.
> Inputs: `docs/PHASE9_BASELINE_ARCHITECTURE_AUDIT.md` and `docs/PHASE9_MULTI_MODEL_REFACTOR_PLAN.md`, followed by direct source verification.

## Review verdict

This review makes six primary decisions:

1. Keep `ModelAdapter` as the stable Agent-facing compatibility port. Do not rename it directly to `BaseModelProvider`.
2. Add a Provider layer below `ModelAdapter`: canonical request/response types, `BaseModelProvider`, protocol transports, `ProviderRegistry`, and a compatibility adapter.
3. Keep `runAgentTurn()` as the single-Agent execution kernel. Add `AgentRuntime` around it; do not rename or rewrite the function in the first migration slice.
4. Use the existing `MultiAgentOrchestrator` as the seed for `AgentOrchestrator`, while replacing only the mock Executor first.
5. Treat `ModelRouter`, unified trace, and `BudgetManager` as Runtime-owned services. Agents express requirements; Providers execute selected targets.
6. Resolve a fixed model target before entering `runAgentTurn()` in the compatibility phase. Routing only inside `ModelAdapter.next()` is too late because context sizing and compaction occur before `next()`.

The minimum safe dependency direction is:

```text
CLI / TTY / Evaluation
        -> AgentOrchestrator (multi-Agent only)
        -> AgentRuntime
        -> runAgentTurn (preserved)
        -> ModelAdapter compatibility port
        -> Model Runtime / Router
        -> ProviderRegistry
        -> BaseModelProvider
        -> Protocol Transport
```

## 1. Current Architecture

### 1.1 Product runtime

The default product path is still a single-Agent CLI:

```mermaid
flowchart LR
    U[User] --> CLI[src/index.ts or src/tty-app.ts]
    CLI --> M[ChatMessage array]
    M --> LOOP[runAgentTurn]
    LOOP --> A[ModelAdapter.next]
    A --> STEP[AgentStep]
    STEP -->|tool_calls| REG[ToolRegistry.execute]
    REG --> RES[ToolResult]
    RES --> LOOP
    STEP -->|assistant| FINAL[Final response]
```

The stable canonical contracts are:

| Contract | Location | Current meaning |
|---|---|---|
| `ChatMessage` | `src/types.ts:23-55` | Provider-neutral conversation and tool history |
| `ToolCall` | `src/types.ts:57-61` | Canonical tool request |
| `AgentStep` | `src/types.ts:69-86` | Canonical assistant or tool-call response |
| `ModelRequestOptions` | `src/types.ts:88-90` | Streaming text callback only |
| `ModelAdapter` | `src/types.ts:92-94` | `next(messages, options) -> AgentStep` |
| `ToolRegistry` | `src/tool.ts:43-132` | Tool discovery, validation, execution, and disposal |

The CLI selects and constructs the model directly:

- mode comes from `MINI_CODE_MODEL_MODE` at `src/index.ts:39`;
- real and legacy configuration are loaded at `src/index.ts:70-95`;
- `MockModelAdapter`, `AnthropicModelAdapter`, or the real-adapter factory is selected at `src/index.ts:110-115`;
- non-TTY input calls `runAgentTurn()` at `src/index.ts:299-312`;
- TTY input calls it at `src/tty-app.ts:1478-1713`.

There is no Provider registry, role-aware model selection, or Runtime composition root. The main loop is nevertheless vendor-neutral because it only sees `ModelAdapter`.

### 1.2 Current model implementations

The real-agent implementation combines several responsibilities in one module:

| Concern | Evidence |
|---|---|
| HTTP retry and timeout | `src/real-agent/adapters.ts:108-145` |
| ToolRegistry-to-provider schema mapping | `src/real-agent/adapters.ts:148-174` |
| Anthropic Messages | `src/real-agent/adapters.ts:254-316` |
| OpenAI Chat Completions | `src/real-agent/adapters.ts:348-442` |
| OpenAI Chat stream aggregation | `src/real-agent/adapters.ts:482-556` |
| OpenAI Responses | `src/real-agent/adapters.ts:585-652` |
| protocol factory | `src/real-agent/adapters.ts:654-667` |
| legacy Anthropic implementation | `src/anthropic-adapter.ts:304-437` |
| deterministic mock | `src/mock-model.ts:24-178` |

`auto` is not capability negotiation; it selects Anthropic Messages directly (`src/real-agent/adapters.ts:654-658,669-670`). All real adapters receive the full `ToolRegistry` through `AdapterOptions` (`src/real-agent/adapters.ts:16-21`) and build provider-specific tool schemas themselves.

The live Planner has a second, incompatible model abstraction:

- `PlannerModelRequest` and `PlannerModelResponse`: `src/multi-agent/live-planner/types.ts:12-43`;
- `PlannerModelAdapter.generatePlan()`: `src/multi-agent/live-planner/types.ts:45-47`;
- provider/model list config: `src/multi-agent/live-planner/types.ts:57-70`;
- supported provider types are only `anthropic-compatible | fake`: `src/multi-agent/live-planner/types.ts:3`;
- the Anthropic-compatible implementation is at `src/multi-agent/live-planner/anthropic-compatible-adapter.ts:71-147`.

This Planner API has useful request identity, latency, usage, and pricing concepts, but duplicates transport, retry, and usage logic instead of sharing the main model path.

### 1.3 Current `runAgentTurn()` lifecycle

`runAgentTurn()` is implemented at `src/agent-loop.ts:117-715`. One invocation represents one user turn, but internally it can make multiple model calls and execute multiple tools.

| Lifecycle stage | Current code |
|---|---|
| Receive messages, model, tools, callbacks | `src/agent-loop.ts:117-137` |
| Initialize per-turn state | `src/agent-loop.ts:138-165` |
| Enter the model/tool iteration loop | `src/agent-loop.ts:188-190` |
| Context statistics and compaction | `src/agent-loop.ts:200-319` |
| Emit model request and call `model.next()` | `src/agent-loop.ts:321-350` |
| Record model response latency | `src/agent-loop.ts:351-358` |
| Handle final/progress/empty assistant output | `src/agent-loop.ts:360-489` |
| Handle content without tool calls | `src/agent-loop.ts:494-534` |
| Execute tool calls sequentially | `src/agent-loop.ts:537-620` |
| Append tool-call/result messages | `src/agent-loop.ts:622-666` |
| Stop for `await_user` | `src/agent-loop.ts:668-688` |
| Stop at caller-supplied `maxSteps` | `src/agent-loop.ts:692-715` |

The concrete flow is:

```text
Input task
  -> append user ChatMessage
  -> prepare/compact context
  -> ModelAdapter.next
  -> AgentStep.tool_calls
  -> ToolRegistry.execute (sequential)
  -> assistant_tool_call + tool_result messages
  -> ModelAdapter.next
  -> AgentStep.assistant
  -> final ChatMessage[]
```

`maxSteps` is optional (`src/agent-loop.ts:123,138,188-190`) and neither default CLI call supplies it (`src/index.ts:303-312`; `src/tty-app.ts:1494-1709`). This makes a Runtime budget layer necessary.

### 1.4 Existing Multi-Agent experimental path

The repository already contains a separate experimental state machine:

| Component | Location |
|---|---|
| Plan, step, state, budget, role-specific interfaces | `src/multi-agent/types.ts:25-237` |
| Mock/Scripted Planner | `src/multi-agent/planner.ts:64-178` |
| Mock/Scripted Executor | `src/multi-agent/executor.ts:45-136` |
| Rule-based Reviewer | `src/multi-agent/reviewer.ts:32-127` |
| Orchestrator state machine | `src/multi-agent/orchestrator.ts:23-426` |
| Plan validation | `src/multi-agent/plan-validator.ts:49-165` |
| Scheduler | `src/multi-agent/scheduler.ts:3-50` |
| Context builders | `src/multi-agent/context-builder.ts:22-82` |
| Checkpoint and trace store | `src/multi-agent/state-store.ts:17-129` |
| Live Planner | `src/multi-agent/live-planner/live-planner-agent.ts:50-239` |

The Orchestrator supports dependency scheduling, retry, replan, review, checkpoint, and resume. It accepts injected Planner, Executor, and Reviewer implementations (`src/multi-agent/orchestrator.ts:40-53`), but defaults to `MockPlannerAgent`, `MockExecutorAgent`, and `RuleBasedReviewer` (`src/multi-agent/orchestrator.ts:67-72`).

It is not connected to the default CLI:

- `src/index.ts` and `src/tty-app.ts` do not import it;
- the only packaged entry points are `debug:multi-agent` and `eval:multi-agent` (`package.json:21-22`);
- the current Executor is scenario-driven and sometimes reads `package.json` directly instead of using a model/tool loop (`src/multi-agent/executor.ts:45-133`);
- `ScriptedExecutorAgent` is only an empty subclass of the mock (`src/multi-agent/executor.ts:136`);
- the scheduler always selects `readySteps[0]`, even when multiple steps are ready (`src/multi-agent/scheduler.ts:39-48`).

### 1.5 Current architecture assessment

MiniCode has good canonical Agent semantics but four disconnected execution lanes:

1. default single-Agent CLI;
2. real-agent protocol adapters;
3. experimental Multi-Agent state machine;
4. live Planner/evaluation model path.

The design task is therefore integration and boundary correction, not a ground-up rewrite.

## 2. Design Goals

### 2.1 Functional goals

The target Runtime must support:

- OpenAI GPT, DeepSeek, Claude, Grok, Qwen, and local models;
- fixed model assignment per Agent role;
- deterministic dynamic routing by capability, task complexity, cost, and latency;
- Supervisor, Executor, and Reviewer roles;
- the existing tool, MCP, memory, Skill, session, compaction, and sandbox behavior;
- unified identity, trace, budget, checkpoint, and benchmark data;
- single-Agent and Multi-Agent execution through the same production model/tool path.

### 2.2 Compatibility goals

The following contracts remain unchanged during the first implementation slice:

- `ModelAdapter.next(messages, options)`;
- `ChatMessage` tool-call/result pairing;
- `AgentStep` assistant/tool-call discrimination;
- `runAgentTurn()` name, input semantics, streaming callbacks, and `ChatMessage[]` return;
- default CLI behavior and model-mode selection;
- session JSONL read compatibility;
- old real-agent config and environment variable names;
- mock and scripted Multi-Agent fixtures.

The user-provided Phase 8 acceptance baseline of `415/415` tests and Real Agent E2E is a hard migration gate. This review does not re-run or independently re-certify those results because test and Provider execution are explicitly out of scope.

### 2.3 Non-goals for the first slice

- no parallel write Executors;
- no model-based Reviewer by default;
- no per-model-call dynamic switching inside an active `runAgentTurn()`;
- no new session file format;
- no forced migration from legacy config;
- no deletion of existing adapters or evaluation scripts;
- no claim that OpenAI-compatible endpoints have identical capabilities.

### 2.4 Dependency rules

```text
Agent expresses intent and required capabilities.
Router selects a ModelTarget.
Provider executes that target.
Runtime owns identity, budget, cancellation, and trace.
Tool policy gates execution before side effects.
Orchestrator owns multi-Agent scheduling and state transitions.
```

Forbidden dependencies:

- Provider must not own or query a global `ToolRegistry`;
- Agent must not select a vendor or read credentials;
- Tool must not route models;
- Router must not execute tools or mutate shared state;
- Reviewer must not be the first security boundary;
- Orchestrator must not implement provider protocol mapping;
- evaluation must not copy a separate production Agent loop.

## 3. Model Layer Refactor

### 3.1 Current structure

```text
runAgentTurn
  -> ModelAdapter.next(ChatMessage[])
       -> MockModelAdapter
       -> legacy AnthropicModelAdapter
       -> createRealAgentAdapter(protocol switch)
            -> AnthropicMessagesRealAdapter
            -> OpenAIChatCompletionsRealAdapter
            -> OpenAIResponsesRealAdapter

LivePlannerAgent
  -> PlannerModelAdapter.generatePlan(PlannerModelRequest)
       -> AnthropicCompatiblePlannerAdapter
       -> FakePlannerModelAdapter
```

This already decouples `runAgentTurn()` from HTTP details, but it does not provide a complete Provider abstraction.

### 3.2 Can `ModelAdapter` directly become `BaseModelProvider`?

No. A direct rename or expansion is not recommended.

`ModelAdapter` is an Agent-facing port: it accepts a transcript and returns semantic `AgentStep`. A Provider abstraction must additionally express:

- provider and model target identity;
- explicit tool descriptors rather than a captured registry;
- context window and feature capabilities;
- generation purpose and parameters;
- cancellation and deadlines;
- request/attempt identity;
- normalized finish reasons and errors;
- latency, retries, usage, cached/reasoning tokens, and cost metadata;
- transport/protocol selection.

Directly adding those required properties to `ModelAdapter` would break structural test doubles and current callers. Existing tests commonly implement the small interface with object literals, and the main loop depends only on the two-line contract at `src/types.ts:92-94`.

The current `ProviderUsage` also contains only input, output, total, and source (`src/types.ts:1-6`). It cannot represent cached tokens, reasoning tokens, cost, request ID, or partial/estimated usage.

### 3.3 Old architecture

```mermaid
flowchart TD
    LOOP[runAgentTurn] --> MA[ModelAdapter]
    MA --> FACTORY[protocol switch]
    FACTORY --> ANT[Anthropic adapter]
    FACTORY --> OCHAT[OpenAI Chat adapter]
    FACTORY --> ORESP[OpenAI Responses adapter]
    ANT --> GLOBALTOOLS[Captured ToolRegistry]
    OCHAT --> GLOBALTOOLS
    ORESP --> GLOBALTOOLS
    PLAN[LivePlannerAgent] --> PMA[PlannerModelAdapter]
    PMA --> PANT[Separate Anthropic-compatible transport]
```

The problem is not vendor imports in the loop; it is that provider, protocol, tool serialization, retry, model inventory, and selection are mixed, while the Planner has a parallel transport stack.

### 3.4 Required intermediate layers

The target Model layer should contain these concepts:

```ts
type ModelTarget = {
  id: string
  providerId: string
  upstreamModel: string
  protocol: string
  capabilities: ModelCapabilities
  limits: {
    contextWindow: number
    maxOutputTokens: number
  }
  pricing?: ModelPricing
}

type ModelRequest = {
  messages: ChatMessage[]
  tools: ModelToolDescriptor[]
  purpose: 'agent' | 'planning' | 'review' | 'compaction' | 'repair'
  parameters: {
    temperature?: number
    maxOutputTokens?: number
    responseSchema?: unknown
  }
  identity: ModelInvocationIdentity
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
}

type ModelResponse = {
  step: AgentStep
  providerId: string
  targetId: string
  model: string
  protocol: string
  requestId: string
  attempt: number
  latencyMs: number
  finishReason?: string
  usage?: ModelUsage
  rawArtifactRef?: string
}

abstract class BaseModelProvider {
  abstract readonly providerId: string
  abstract invoke(
    target: ModelTarget,
    request: ModelRequest,
  ): Promise<ModelResponse>
}
```

Additional required components:

| Component | Responsibility |
|---|---|
| `ModelCapabilities` | Tools, streaming, structured output, reasoning, system messages, context limits |
| `NormalizedProviderError` | Provider/model/request identity, retryability, status/code, safe message |
| `ProtocolTransport` | HTTP/SSE and provider payload mapping |
| `ProviderRegistry` | Provider lifecycle and immutable model inventory |
| `ModelRouter` | Select a valid target from Runtime context |
| `ProviderModelAdapter` | Fixed-target bridge that still implements `ModelAdapter` |
| `ResolvedModelSession` | `{ adapter, descriptor, routingDecision }` supplied before the loop |

`AgentStep` remains the canonical semantic result. `BaseModelProvider` returns richer metadata around it rather than replacing it.

### 3.5 Target architecture

```mermaid
flowchart LR
    LOOP[runAgentTurn] --> COMPAT[ProviderModelAdapter implements ModelAdapter]
    COMPAT --> MR[Model Runtime]
    MR --> ROUTER[ModelRouter]
    ROUTER --> REG[ProviderRegistry]
    REG --> OP[OpenAIProvider]
    REG --> AP[AnthropicProvider]
    REG --> DP[DeepSeekProvider]
    REG --> GP[GrokProvider]
    REG --> QP[QwenProvider]
    REG --> LP[LocalModelProvider]
    OP --> OAT[OpenAI protocol transports]
    DP --> OCT[OpenAI-compatible transport]
    GP --> OCT
    QP --> OCT
    LP --> OCT
    AP --> AMT[Anthropic Messages transport]
```

Provider identity and protocol must be separate. DeepSeek, Grok, Qwen, and local endpoints may reuse an OpenAI-compatible transport, but each must declare explicit headers, parameter differences, tool-call behavior, stream behavior, usage mapping, and capability overrides. They must not silently inherit every OpenAI assumption.

| Model family | Recommended implementation |
|---|---|
| OpenAI GPT | `OpenAIProvider`, prefer Responses when configured, retain Chat transport |
| Claude | `AnthropicProvider` plus Anthropic Messages transport |
| DeepSeek | `DeepSeekProvider` or vendor profile over `OpenAICompatibleTransport` |
| Grok | `GrokProvider` or vendor profile over compatible Chat/Responses transport |
| Qwen | `QwenProvider` profile, selected compatible transport per deployment |
| Local model | `LocalModelProvider` with explicit endpoint, auth mode, and capability declaration |

### 3.6 Critical routing/compaction constraint

The prior refactor plan's simple chain `runAgentTurn -> RoutedModelAdapter.next -> ModelRouter` is safe only when the routed target is already fixed for the whole turn.

`runAgentTurn()` uses the separate `modelName` before invoking `next()`:

- context statistics start at `src/agent-loop.ts:200-211`;
- snip, microcompact, context collapse, and auto-compact run at `src/agent-loop.ts:213-319`;
- the actual `model.next()` is not called until `src/agent-loop.ts:350`;
- context windows currently come from model-name string rules at `src/utils/model-context.ts:13-19,71-120,122-138`.

If routing happens only inside `next()`, MiniCode can compact for model A's window and then call model B. The Phase 9.2 compatibility design must therefore resolve before the loop:

```text
AgentRuntime.resolveModelSession(role, task, purpose=agent)
  -> ResolvedModelSession { adapter, descriptor, routingDecision }
  -> runAgentTurn(
       model = session.adapter,
       modelName = session.descriptor.upstreamModel
     )
```

Per-call dynamic routing inside one Agent turn is deferred until the loop exposes an explicit preflight model-invocation boundary and compaction consumes the selected target's capabilities rather than a free-form string.

### 3.7 Migration plan

1. Preserve `ModelAdapter`, `ChatMessage`, `AgentStep`, and `runAgentTurn()`.
2. Introduce canonical `ModelTarget`, request/response, capability, usage, and error contracts.
3. Extract the existing Anthropic/OpenAI protocol mapping, SSE, retry, and usage code behind `BaseModelProvider`.
4. Add `ProviderModelAdapter` for one fixed target and one explicit scoped tool descriptor list.
5. Convert `PlannerModelAdapter` calls to the same Provider API while keeping Planner parsing/repair logic.
6. Add `ProviderRegistry` and a compatibility loader for the current single-model config.
7. Add fixed role routing before enabling complexity-based routing.
8. Retire duplicated legacy transport only after fake-fetch contract parity is proven.

## 4. Agent Runtime Refactor

### 4.1 Keep `runAgentTurn()`

The function should remain exported under its current name and retain its current behavior. It already implements a loop; renaming it to `runAgentLoop()` would not create a new architectural boundary and would affect 19 static definition/call sites across `src/`, `scripts/`, and `test/`.

It also centralizes behavior that is expensive to reproduce correctly:

- streaming and progress callbacks;
- thinking continuation and empty-response recovery;
- context compaction/collapse;
- tool-result replacement and budgeted context visibility;
- tool call/result message ordering;
- `await_user` and final termination.

An internal private loop may be extracted later, but the public compatibility function should stay.

### 4.2 Add `AgentRuntime`, not a replacement loop

`AgentRuntime` is the missing single-Agent execution facade:

```ts
type AgentRunRequest = {
  identity: AgentExecutionIdentity
  messages: ChatMessage[]
  cwd: string
  requiredCapabilities: Partial<ModelCapabilities>
  allowedTools: string[]
  budget: BudgetHandle
  purpose: 'agent' | 'planning' | 'review' | 'compaction'
  callbacks?: AgentUiCallbacks
}

type AgentRunResult = {
  messages: ChatMessage[]
  finalResponse?: string
  terminationReason: string
  toolCalls: StepToolCallRecord[]
  usage: AggregatedUsage
  artifacts: ArtifactReference[]
  routingDecisions: string[]
  traceSpanId: string
}

class AgentRuntime {
  runTurn(request: AgentRunRequest): Promise<AgentRunResult>
}
```

Its responsibility is to:

1. resolve the role/model target before context preparation;
2. create a `ProviderModelAdapter` bound to that target;
3. create a `ScopedToolRegistry` from `allowedTools`;
4. create identity, budget, cancellation, and trace handles;
5. call the existing `runAgentTurn()`;
6. derive a structured result from message delta plus an in-memory observer;
7. report trace-persistence failure without changing model/tool semantics.

### 4.3 Runtime layering

```mermaid
flowchart TD
    UI[CLI or ExecutorAgent] --> AR[AgentRuntime.runTurn]
    AR --> PRE[Resolve model session]
    AR --> SCOPE[Create scoped tools]
    AR --> BUD[Create budget handle and deadline]
    AR --> OBS[Create composite observer]
    PRE --> LOOP[runAgentTurn preserved]
    SCOPE --> LOOP
    BUD --> LOOP
    OBS --> LOOP
    LOOP --> RESULT[AgentRunResult]
```

`AgentRuntime` is needed for both single-Agent and Multi-Agent operation. `AgentOrchestrator` is needed only above it when more than one role must be scheduled.

### 4.4 Structured result compatibility

Today `runAgentTurn()` returns only `ChatMessage[]`; termination reason is emitted through a best-effort observer. The loop deliberately swallows observer failures (`src/agent-loop.ts:150-155`).

During the compatibility phase, `AgentRuntime` should use both:

- message delta to pair `assistant_tool_call.toolUseId` with `tool_result.toolUseId` and capture final output/usage;
- an in-memory observer to capture `turn_completed.termination_reason` and precise call IDs/durations.

The durable trace sink must not be the sole source of production state. A later, backward-compatible overload such as `runAgentTurnDetailed()` may return a typed termination record, but changing the existing return type is not required for Phase 9.2.

### 4.5 Minimal-intrusion entry path

Phase 9.2 should initially keep the default CLI call unchanged. The new path can be exercised through a feature flag or evaluation composition root:

```text
legacy/default:
  CLI -> runAgentTurn(existing ModelAdapter)

new/shadow:
  CLI or harness -> AgentRuntime -> runAgentTurn(ProviderModelAdapter)

multi-Agent opt-in:
  AgentOrchestrator -> ProductionExecutorAgent -> AgentRuntime -> runAgentTurn
```

Once compatibility gates pass, the default single-Agent CLI may call `AgentRuntime`, while `runAgentTurn()` remains the internal kernel.

### 4.6 Why `AgentOrchestrator` is still required

`AgentRuntime` runs one Agent assignment. It should not own:

- DAG scheduling;
- plan validation;
- step leases;
- retry/replan policy;
- checkpoint/resume;
- cross-Agent state transitions;
- final task review and synthesis.

Those belong to `AgentOrchestrator`. The existing `MultiAgentOrchestrator` already has the state transition table (`src/multi-agent/orchestrator.ts:23-38`) and run loop (`src/multi-agent/orchestrator.ts:75-137`), so it should be evolved, not duplicated.

## 5. Multi-Agent Integration

### 5.1 Reusable experiment code

| Existing asset | Reuse decision |
|---|---|
| `TaskPlan`, `PlanStep`, dependencies, attempts, criteria | Reuse and version |
| `PlannerAgent`, `ExecutorAgent`, `DeterministicReviewer` injection points | Reuse as transitional ports |
| Orchestrator state transitions | Reuse |
| plan parser and validator | Reuse |
| context builders and dependency summaries | Reuse; add identity/artifact references |
| retry, replan, review flow | Reuse |
| state-store run layout and atomic state replacement | Reuse as v1 migration source |
| live Planner parse/validate/repair logic | Reuse above common Provider layer |
| rule-based Reviewer | Keep as mandatory deterministic first gate |

### 5.2 Mock-only code

| Code | Why it is not production execution |
|---|---|
| `MockPlannerAgent` | Generates plans from scenario strings (`src/multi-agent/planner.ts:64-175`) |
| `ScriptedPlannerAgent` | Empty subclass (`src/multi-agent/planner.ts:178`) |
| `MockExecutorAgent` | Scenario branches and direct file reads (`src/multi-agent/executor.ts:45-133`) |
| `ScriptedExecutorAgent` | Empty subclass (`src/multi-agent/executor.ts:136`) |
| `memory://` artifacts | Synthetic result records (`src/multi-agent/executor.ts:29-36`) |
| current multi-agent evaluation | Validates mock orchestration, not model execution |

These implementations should remain for deterministic tests. They should not be renamed to production classes or removed when the real Executor is added.

### 5.3 Why the experiment is not in the default CLI

The absence is intentional in code, even if not stated as a formal design decision:

1. the default Planner and Executor are mocks;
2. there is no role-aware model registry or Router;
3. tool allowlists are verified after execution by the Reviewer, not enforced before execution;
4. there is no production artifact/transcript contract;
5. timeout, cancellation, token/cost budgets, and trace identities are fragmented;
6. checkpoint resume cannot guarantee exactly-once side effects;
7. the scheduler is serial despite a `parallelizable` plan field.

The default CLI must not be wired to this path until the real Executor and pre-execution tool scope exist.

### 5.4 Upgrade from mock/scripted Executor to real Executor

Add `ProductionExecutorAgent implements ExecutorAgent` and inject it through the existing Orchestrator option at `src/multi-agent/orchestrator.ts:40-53`.

```text
ProductionExecutorAgent.executeStep(request)
  -> build Executor-local system/user messages
  -> include objective summary, immutable step, dependencies, and criteria
  -> create ScopedToolRegistry(request.allowedTools)
  -> resolve role=executor ModelTarget
  -> AgentRuntime.runTurn()
  -> derive StepExecutionResult from message delta + trace collector
  -> persist transcript/artifact references
  -> return to existing Orchestrator review/retry/replan flow
```

The same scoped tool set must be used for both:

- the schemas shown to the model;
- the registry used by `ToolRegistry.execute()`.

This is important because current real adapters capture a `ToolRegistry` when constructed. A production Executor must construct its compatibility adapter with the scoped registry, not with the global registry.

Recommended result mapping:

| Runtime outcome | `StepExecutionResult` candidate |
|---|---|
| `assistant_final` | `completed`, pending deterministic review |
| `await_user` | `blocked` |
| step/model/tool budget exhausted | `failed` with normalized budget code |
| Provider/runtime exception | `failed` with failure stage and retryability |
| cancellation/deadline | `cancelled` |
| process interruption before result checkpoint | `interrupted` |

### 5.5 Supervisor integration

The first production Supervisor can implement the existing `PlannerAgent` contract using `LivePlannerAgent`'s parsing, validation, prompt versioning, and repair behavior. Its model call should go through the common Provider layer with `purpose='planning'` and a Supervisor route.

Supervisor responsibilities:

- produce or revise a validated plan;
- set dependencies, allowed tools, expected outputs, and success criteria;
- decide retry, replan, clarification, or final synthesis from structured results;
- never advance persisted state directly.

The Orchestrator remains the authority that applies a decision and persists the state transition.

### 5.6 Reviewer integration

Use two stages:

1. mandatory deterministic `RuleBasedReviewer`;
2. optional model Reviewer for semantic quality when deterministic evidence is insufficient.

The current step Reviewer only implements `tool_called`, `tool_not_called`, and `artifact_exists` branches (`src/multi-agent/reviewer.ts:57-85`), although eleven criterion types exist (`src/multi-agent/types.ts:5-16`). Missing deterministic evaluators should be filled before enabling a model Reviewer.

A model Reviewer must not override a deterministic security or policy failure.

### 5.7 Initial scheduling constraint

Keep execution serial in Phase 9.3. The existing state store has no revision/CAS/lease, and the scheduler always selects the first ready step. Parallel read-only steps may be introduced only after assignment leases and optimistic concurrency exist. Parallel mutating steps additionally require isolated workspaces and explicit merge review.

## 6. Role System

### 6.1 Current state

There is no shared `AgentRole` concept in the current code. `ChatMessage.role` describes message protocol roles, not runtime Agent roles. `PlannerAgent`, `ExecutorAgent`, and `DeterministicReviewer` imply roles through separate interfaces (`src/multi-agent/types.ts:170-210`), but those roles are absent from:

- single-Agent runtime context;
- model request metadata;
- tool context;
- session events;
- harness trace;
- shared state identity.

### 6.2 Proposed `AgentRole`

Use a JSON-stable string union with uppercase symbols and lowercase serialized values:

```ts
const AgentRole = {
  SINGLE: 'single',
  SUPERVISOR: 'supervisor',
  EXECUTOR: 'executor',
  REVIEWER: 'reviewer',
} as const

type AgentRole = typeof AgentRole[keyof typeof AgentRole]
```

This is preferable to a numeric TypeScript enum because trace, state, config, and benchmark files must remain language-neutral and readable.

### 6.3 Role responsibilities

| Role | Primary responsibility | Default tool scope | Default model purpose |
|---|---|---|---|
| `single` | Preserve current CLI behavior | Existing user-approved registry | `agent` |
| `supervisor` | Plan, delegate, replan, synthesize | State/delegation plus optional read-only discovery | `planning` |
| `executor` | Complete one immutable step | Step-scoped allowlist | `agent` |
| `reviewer` | Validate evidence and quality | Read-only artifacts/evaluators | `review` |

Supervisor and Reviewer should not inherit all write, shell, network, or MCP capabilities by default.

### 6.4 Identity model

Runtime should create an immutable identity object:

```ts
type AgentExecutionIdentity = {
  runId: string
  taskId: string
  agentId: string
  agentRole: AgentRole
  stepId?: string
  attempt: number
}
```

Placement:

- `runId` and `taskId` are created by CLI/Orchestrator at task admission;
- `agentId`, role, step, and attempt are created by Orchestrator assignment;
- the immutable identity is held in `AgentExecutionContext`;
- a reference is persisted in `SharedAgentState.agents` and `assignments`;
- it is injected into model requests, tool contexts, artifacts, checkpoints, and every trace envelope.

The required record:

```json
{
  "run_id": "...",
  "agent_role": "executor",
  "model": "deepseek-coder",
  "task_id": "..."
}
```

must appear in model invocation events and the resolved run manifest. `model` should not be a fixed field of `AgentExecutionIdentity`, because Router fallback can change the actual target. The identity stores the requested routing profile; each `model_request`/`model_response` event stores the actual provider, target, and model.

## 7. Model Registry

### 7.1 Does the current config system support it?

Not for the product runtime.

The main real-agent config supports one protocol, one endpoint, and one model through environment references (`src/real-agent/config.ts:3-43,80-143`; `config/real-agent.example.json:1-11`). The CLI then instantiates exactly one adapter.

The Planner config has a useful `providers[] -> models[]` shape (`src/multi-agent/live-planner/types.ts:57-70`; `src/multi-agent/live-planner/config.ts:59-160`), but it is benchmark-specific, recognizes only `anthropic-compatible | fake`, and does not define roles, capabilities, fallbacks, or product Runtime behavior.

### 7.2 Recommended file format

Use versioned JSON first, for example `config/models.example.json` during implementation.

Reasons:

- all current project configuration is JSON;
- current loaders use `JSON.parse` plus explicit validation;
- `package.json:29-39` contains no YAML parser;
- JSON avoids adding a dependency solely for initial registry support;
- resolved config can be hashed and replayed deterministically.

If human-authored YAML is later required, add it as a parser frontend to the same validated in-memory schema. Do not hand-write a YAML subset.

### 7.3 Recommended schema

```json
{
  "schemaVersion": "2.0",
  "providers": {
    "openai-main": {
      "type": "openai",
      "baseUrlEnv": "MINICODE_OPENAI_BASE_URL",
      "apiKeyEnv": "MINICODE_OPENAI_API_KEY"
    },
    "deepseek-main": {
      "type": "deepseek",
      "baseUrlEnv": "MINICODE_DEEPSEEK_BASE_URL",
      "apiKeyEnv": "MINICODE_DEEPSEEK_API_KEY"
    },
    "anthropic-main": {
      "type": "anthropic",
      "baseUrlEnv": "MINICODE_ANTHROPIC_BASE_URL",
      "apiKeyEnv": "MINICODE_ANTHROPIC_API_KEY"
    },
    "local-dev": {
      "type": "local",
      "baseUrlEnv": "MINICODE_LOCAL_BASE_URL",
      "apiKeyEnv": "MINICODE_LOCAL_API_KEY",
      "authOptional": true
    }
  },
  "models": {
    "supervisor-primary": {
      "provider": "openai-main",
      "model": "gpt-5",
      "protocol": "openai-responses",
      "capabilities": {
        "toolCalling": true,
        "structuredOutput": true,
        "contextWindow": 128000
      }
    },
    "executor-primary": {
      "provider": "deepseek-main",
      "model": "deepseek-coder",
      "protocol": "openai-chat-completions",
      "capabilities": {
        "toolCalling": true,
        "structuredOutput": false,
        "contextWindow": 128000
      }
    },
    "reviewer-primary": {
      "provider": "anthropic-main",
      "model": "claude",
      "protocol": "anthropic-messages",
      "capabilities": {
        "toolCalling": false,
        "structuredOutput": true,
        "contextWindow": 200000
      }
    }
  },
  "routingProfiles": {
    "default": {
      "roles": {
        "single": { "primary": "executor-primary", "fallbacks": [] },
        "supervisor": { "primary": "supervisor-primary", "fallbacks": [] },
        "executor": { "primary": "executor-primary", "fallbacks": [] },
        "reviewer": { "primary": "reviewer-primary", "fallbacks": [] }
      }
    }
  }
}
```

Secrets are never stored in the file. Only environment-variable names are persisted. Provider and model definitions are deliberately separate so that one endpoint can expose multiple model targets without duplicating credentials and transport configuration.

Qwen, Grok, and additional local endpoints use the same schema by adding provider profiles and model targets. The provider type selects quirks/capability defaults; the protocol selects wire transport.

### 7.4 Registry responsibilities

`ProviderRegistry` should:

- instantiate Providers from validated definitions;
- reject duplicate provider and target IDs;
- resolve environment references without exposing values in logs/state;
- expose an immutable target/capability/pricing snapshot;
- validate provider/protocol/model compatibility;
- own Provider lifecycle and disposal;
- report health/conformance status separately from routing;
- provide descriptors to Router, not select targets itself.

### 7.5 Loading flow

```mermaid
flowchart LR
    PATH[CLI default or MINI_CODE_MODELS_CONFIG] --> LOAD[Read config]
    LOAD --> VALIDATE[Schema validation]
    VALIDATE --> ENV[Resolve env references]
    ENV --> PROVIDERS[Instantiate Providers/transports]
    PROVIDERS --> REG[Immutable ProviderRegistry]
    REG --> TARGETS[Validate model targets/capabilities]
    TARGETS --> POLICIES[Load routing profiles]
    POLICIES --> HASH[Record schema/config hash and safe snapshot]
    HASH --> RUNTIME[Inject into Runtime]
```

Only the composition root reads the config. Agents and Providers receive typed objects and do not read files or process environment directly.

### 7.6 Backward compatibility

Implement a pure v1-to-v2 compatibility transform:

```text
current real-agent config
  -> one provider definition
  -> one model target
  -> one routing profile shared by single/supervisor/executor/reviewer
```

The old path, environment names, and `MINI_CODE_MODEL_MODE=real` semantics remain valid. The transform must not rewrite the user's file. Its safe resolved snapshot and hash are recorded in trace/benchmark provenance.

## 8. Model Router

### 8.1 Layer placement

`ModelRouter` belongs logically to the Runtime layer.

It may live physically under `src/router/` as proposed by the refactor plan, but its ownership and lifecycle should be Runtime-level:

- Agent layer supplies role, purpose, and required capabilities;
- Model layer supplies target inventory and Provider execution;
- Runtime supplies task identity, budgets, policy, prior attempts, and experiment cohort;
- Router returns a decision without invoking the Provider.

Putting Router in the Agent layer couples roles to vendor policy. Putting it inside a Provider makes cross-provider selection impossible. Runtime is the only layer with all required constraints.

### 8.2 Router contract

```ts
type RoutingContext = {
  identity: AgentExecutionIdentity
  purpose: ModelRequest['purpose']
  requiredCapabilities: Partial<ModelCapabilities>
  estimatedInputTokens: number
  requestedMaxOutputTokens: number
  taskComplexity?: 'simple' | 'standard' | 'complex'
  riskLevel?: 'low' | 'medium' | 'high'
  budget: BudgetSnapshot
  priorFailures: NormalizedProviderError[]
  routingProfile: string
  experiment?: { id: string; cohort: string }
}

type RoutingDecision = {
  decisionId: string
  target: ModelTarget
  fallbackTargetIds: string[]
  policyId: string
  policyVersion: string
  reasons: string[]
  candidateTargetIds: string[]
  rejectedCandidates: Array<{ targetId: string; reason: string }>
}
```

Every decision is emitted before a model request so an experiment can explain why a target was selected.

### 8.3 Fixed routing

The first implementation is role binding:

```text
Supervisor -> supervisor-primary (GPT example)
Executor   -> executor-primary   (DeepSeek example)
Reviewer   -> reviewer-primary   (Claude example)
```

The commercial model names are deployment configuration, not hardcoded policy. Fixed routing is deterministic, easy to test, and sufficient to prove the Multi-Model Runtime boundary.

### 8.4 Dynamic routing

Dynamic routing follows fixed routing and uses two stages:

1. hard filters;
2. deterministic scoring.

Hard filters reject targets when:

- required tool calling or structured output is unsupported;
- estimated context exceeds the effective input limit;
- provider credentials/endpoint are unavailable;
- data/network policy disallows the provider;
- output/token/cost/deadline budgets cannot admit the request;
- the protocol cannot replay the existing tool/thinking history safely.

Scoring may then consider:

- task complexity declared by Supervisor plus deterministic signals;
- coding/planning/review purpose;
- estimated cost;
- observed latency and error rate;
- experiment cohort;
- prior failure type.

Example policy:

```text
simple, read-only, short-context step -> small low-cost capable target
complex plan or high-risk review       -> larger structured-output target
tool-heavy coding step                 -> strongest available tool-calling code target
```

Do not ask the same untrusted model to self-classify and route itself without deterministic bounds.

### 8.5 Routing time

Phase 9.2 routes once per `AgentRuntime.runTurn()` before `runAgentTurn()`. This guarantees the context profile matches the actual target.

Phase 9.3 may route at each model-invocation boundary only after:

- context preparation consumes the selected target descriptor;
- `purpose` distinguishes main execution from compaction/summary calls;
- canonical history is known to be replayable by the fallback protocol;
- model/tool side effects have idempotency protections.

Context collapse and auto-compact currently reuse `args.model` (`src/agent-loop.ts:256-261,296-299`). Without an explicit purpose, a dynamic Router could incorrectly treat summary calls as normal Executor calls.

### 8.6 Fallback rules

- fallback only on normalized retryable transport/provider/capability failures;
- do not hide task-quality failures by silently switching models;
- trace every target change as a new decision/request span;
- count Provider retries and Router fallbacks against one Runtime budget;
- never re-execute a mutating tool because a later model request failed;
- disallow cross-protocol fallback when canonical tool/thinking history cannot be mapped losslessly;
- cap fallback count and total wall time;
- keep authentication and invalid-request errors non-retryable by default.

## 9. Trace Schema

### 9.1 Current fragmentation

| Trace system | Strengths | Missing fields/behavior |
|---|---|---|
| Harness trace | `schema_version`, `run_id`, sequence, timestamp, loop/tool events | no task/Agent role; default CLI does not attach it; summary response drops usage |
| Multi-Agent trace | plan/step/state/counter events | no sequence, role, model, tokens, common redaction, or typed status |
| Planner trace | provider/model/request, latency, token usage, repair status | no run/task/role/schema/sequence; benchmark-local |

Evidence:

- harness envelope and observer: `src/debug/harness-trace.ts:68-85`;
- harness recorder identity/sequence: `src/debug/harness-trace.ts:204-264`;
- summary response omits `AgentStep.usage`: `src/debug/harness-trace.ts:160-187`;
- Multi-Agent trace: `src/multi-agent/types.ts:220-237` and `src/multi-agent/state-store.ts:56-65`;
- Planner trace: `src/multi-agent/live-planner/types.ts:138-166`;
- default CLI calls do not pass an observer: `src/index.ts:303-312`; `src/tty-app.ts:1494-1709`.

### 9.2 Unified `AgentEvent`

```ts
type AgentEvent = {
  schema_version: 2
  event_id: string
  sequence: number
  event_type: AgentEventType
  timestamp: string

  run_id: string
  task_id: string
  trace_id: string
  span_id: string
  parent_span_id?: string

  agent_id?: string
  agent_role?: AgentRole
  plan_id?: string
  step_id?: string
  attempt?: number
  turn_index?: number

  provider_id?: string
  model_target_id?: string
  model?: string
  request_id?: string
  routing_decision_id?: string

  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  cost?: { amount: number; currency: string; estimated: boolean }

  tool_name?: string
  tool_call?: {
    id: string
    input_summary?: unknown
    idempotency_key?: string
  }
  tool_result?: {
    ok: boolean
    output_summary?: string
    output_bytes?: number
    artifact_ref?: string
  }

  latency_ms?: number
  status: 'started' | 'succeeded' | 'failed' | 'blocked' | 'cancelled' | 'budget_exceeded'
  success?: boolean
  error?: NormalizedError
  payload?: Record<string, unknown>
  artifact_refs?: string[]
}
```

The required fields from this review are present explicitly: `run_id`, `task_id`, `agent_role`, `model`, `event_type`, `timestamp`, `input_tokens`, `output_tokens`, `tool_name`, `tool_result`, `latency_ms`, and `status`.

Unknown token counts remain absent/null rather than being recorded as zero. This distinguishes “provider reported zero” from “provider did not report usage.”

### 9.3 Where events are generated

The Runtime Event Bus owns the envelope:

- assigns `event_id`, sequence, run/task identity, trace/span IDs, timestamp, and common status;
- applies schema validation and redaction;
- fans out to summary/full JSONL, state references, UI, and benchmark collectors.

Each layer emits its domain payload:

| Layer | Events |
|---|---|
| Orchestrator | run/task/plan/assignment/review/replan/checkpoint transitions |
| AgentRuntime | agent/turn start/end, termination, context preparation |
| Router | candidate filtering, decision, fallback |
| Provider invoker | model request/attempt/retry/response/failure and usage |
| Scoped tools | policy decision, start/result/failure and artifacts |
| State store | checkpoint/version/conflict/resume |
| BudgetManager | reservation, settlement, warning, exceeded |

Events should not be generated only in the Provider because it does not own task/role/state identity. They should not be generated only in the Agent because Provider retries and tool policy events occur below it. Runtime context is the correlation boundary.

### 9.4 Migration adapters

Add adapters rather than rewriting all event sites at once:

```text
AgentLoopObserver events
  -> AgentEvent adapter with current AgentExecutionContext

MultiAgentStateStore.appendTrace events
  -> Orchestrator AgentEvent adapter

PlannerTraceEvent
  -> Provider/Planner AgentEvent adapter
```

The new recorder can dual-write the old trace format for existing evaluators until those evaluators consume schema v2.

### 9.5 Redaction and persistence

- normal CLI writes summary trace by default;
- full prompts, tool output, and raw provider payload are explicit opt-in;
- all sinks reuse and extend `src/debug/trace-redaction.ts`;
- full tool/model results are stored as artifacts with hash, size, media type, owner, and redaction status;
- trace stores summaries and artifact references, not unrestricted raw payload;
- recorder failure must not change Agent behavior, but shared state must set `traceIncomplete=true` and retain the failure reason.

## 10. Budget Manager

### 10.1 Current budget gaps

Budget logic currently exists in several places:

- optional `runAgentTurn.maxSteps`, not supplied by default CLI;
- Multi-Agent counters and duration at `src/multi-agent/orchestrator.ts:371-379`;
- Multi-Agent limits at `src/multi-agent/types.ts:108-117,249-259`;
- Planner request/token/failure/duration tracker at `src/multi-agent/live-planner/budget.ts:21-88`;
- Agent-live request and tool counters in `src/evaluation/agent-live.ts:163-195`.

Specific defects:

- Orchestrator uses post-increment `>` checks for Executor/tool counts, allowing overshoot before the next loop;
- one model response can request many tools before the Orchestrator checks the aggregate;
- `maxArtifacts` and `maxArtifactBytes` are defined but not checked by `isBudgetExceeded()`;
- Provider-internal retries are hidden from orchestration budget accounting;
- there is no unified cost budget;
- `ModelRequestOptions` has no `AbortSignal` (`src/types.ts:88-90`);
- `maxSteps` counts model-loop iterations, not tool calls or user turns.

### 10.2 Ownership decision

`BudgetManager` belongs to Runtime.

- Agent layer should receive remaining budget and a scoped handle, not own global counters.
- Model layer reports usage/cost inputs and enforces request-local output caps, but cannot arbitrate tool/turn/task budgets.
- Runtime sees Provider attempts, Router fallback, Agent turns, tools, elapsed time, and task status.

### 10.3 Budget schema

```ts
type BudgetLimits = {
  maxInputTokens?: number
  maxOutputTokens?: number
  maxTotalTokens?: number
  maxCost?: { amount: number; currency: string }
  maxModelRequests?: number
  maxAgentSteps?: number
  maxToolCalls?: number
  maxDurationMs?: number
  maxProviderRetries?: number
  maxRouterFallbacks?: number
  maxArtifacts?: number
  maxArtifactBytes?: number
}

type BudgetState = {
  limits: BudgetLimits
  reserved: BudgetUsage
  consumed: BudgetUsage
  startedAt: string
  deadlineAt?: string
  status: 'active' | 'exhausted' | 'cancelled'
}
```

Use hierarchical scopes:

```text
Run budget
  -> Task budget
      -> Agent assignment budget
          -> Model invocation reservation
          -> Tool invocation reservation
```

A child can be stricter than its parent but cannot exceed the parent's remaining capacity.

### 10.4 Enforcement lifecycle

| Boundary | Action |
|---|---|
| Before routing | reject candidates whose minimum request cannot fit remaining token/cost/time budget |
| Before model request | reserve one request plus estimated input and maximum admitted output |
| Each Provider retry | reserve/count an attempt and emit an event |
| After model response | settle reservation with reported/estimated usage and cost |
| Before every tool call | reserve one tool call before side effects |
| After tool result | settle latency/artifact bytes/status |
| At each Agent iteration | increment `agentSteps`, check deadline/cancellation |
| Before Router fallback | reserve fallback and verify canonical-history compatibility |
| On completion/failure | persist final immutable budget snapshot |

Tool budget checks must happen inside the scoped execution boundary, not only after `StepExecutionResult` returns.

### 10.5 Token and cost accounting

- use provider-reported usage when available;
- record estimated usage separately when reporting is absent;
- price through the selected `ModelTarget.pricing` snapshot;
- record the pricing source/version in provenance;
- charge every Provider retry and Router fallback;
- never convert unknown usage to an exact zero;
- expose input, cached input, reasoning, output, and total tokens when supported.

The compatibility `AgentStep.usage` can continue carrying its current subset. Rich accounting lives in `ModelResponse` and `AgentEvent` until the public types can be versioned safely.

### 10.6 Timeout and cancellation

The Runtime owns one deadline and `AbortController`. The signal must flow through:

```text
AgentOrchestrator
  -> AgentRuntime
  -> ModelRequest
  -> HTTP/SSE transport
  -> ToolContext / CommandExecutor / MCP call
```

`Promise.race` alone is insufficient because it stops waiting but may leave a Provider request or mutating tool running. Adding optional `signal` and `purpose` fields is a backward-compatible future extension to request contexts; existing callers can omit them.

## 11. Migration Strategy

### 11.1 Compatibility invariants

The migration must preserve:

1. exact `ModelAdapter` method shape for existing callers and test doubles;
2. `runAgentTurn()` export, callbacks, and return type;
3. current single-Agent default CLI behavior;
4. current tool schema, validation, permission, and result-message semantics;
5. current session resume/fork/read behavior;
6. current real-agent v1 config and environment variables;
7. current mock Multi-Agent scenario behavior;
8. explicit Real Agent E2E/probe entry points and opt-in network behavior.

### 11.2 Phase 9.1 — design and contract freeze

Scope of this review:

- record the architecture decisions in this document;
- freeze `ChatMessage`, `AgentStep`, `ModelAdapter`, `ToolResult`, and `runAgentTurn()` as compatibility contracts;
- define target Provider, Runtime, role, Router, trace, and budget boundaries;
- identify config/state/trace schema migrations;
- define regression gates without changing source.

Exit criteria:

- decisions reviewed and accepted;
- no source changes;
- no claim of new runtime behavior;
- Phase 8 acceptance baseline designated as the comparison point.

### 11.3 Phase 9.2 — Provider/Runtime foundation

Recommended implementation order:

1. add identity and `AgentEvent` v2 contracts plus adapters for existing traces;
2. add `BudgetManager` with explicit single-Agent default limits;
3. add canonical Model request/response/capability/error types;
4. extract Anthropic/OpenAI/Mock Providers and protocol transports;
5. add `ProviderRegistry` and the v1 config compatibility transform;
6. add fixed-target `ProviderModelAdapter`;
7. add `AgentRuntime` that resolves `ResolvedModelSession` before calling the unchanged loop;
8. run the new path only behind a feature flag/shadow harness until parity is demonstrated.

Compatibility gates:

- all user-provided Phase 8 `415/415` tests remain passing;
- fake-fetch provider tests preserve text, tool-call, streaming, usage, timeout, and error behavior;
- Agent-loop observer/golden traces remain semantically equivalent;
- session fixtures remain readable without migration;
- old real-agent config resolves to the same protocol/model/endpoint;
- Real Agent E2E continues to use an explicit command and budget, never default test execution.

### 11.4 Phase 9.3 — opt-in Multi-Agent Runtime

Recommended order:

1. add pre-execution `ScopedToolRegistry` and capability metadata;
2. add `ProductionExecutorAgent` using `AgentRuntime` and the existing `ExecutorAgent` injection point;
3. keep `MockExecutorAgent` and `ScriptedExecutorAgent` unchanged for deterministic tests;
4. route `LivePlannerAgent` through the common Provider layer as the first Supervisor;
5. retain `RuleBasedReviewer` as the default Reviewer;
6. evolve `MultiAgentRunState` into versioned `SharedAgentState` with identity and budget snapshots;
7. connect an explicit `--multi-agent` or equivalent feature flag; keep it disabled by default;
8. run serial execution only;
9. add model Reviewer, dynamic routing, and parallel Executors only after the serial path is proven.

Compatibility gates:

- legacy CLI and new Multi-Agent CLI can coexist;
- production Executor passes the existing mock-provider Multi-Agent scenarios;
- forbidden tools are blocked before `ToolDefinition.run()`;
- checkpoint/resume does not silently duplicate a committed tool result;
- every task can be correlated from run/task/role/model through tool/result/final events;
- single-Agent vs Multi-Agent benchmark uses the same AgentRuntime and Provider path.

### 11.5 Feature flags and rollback

Recommended independent flags:

- Provider layer v2;
- AgentRuntime facade;
- model registry/router;
- Multi-Agent CLI;
- model Reviewer;
- dynamic routing/fallback;
- parallel Executors;
- full/raw trace.

Flags select an execution path; they must never disable permission, tool policy, or budget checks. Every run records the resolved flag snapshot and config hash.

### 11.6 Test strategy

| Layer | Required deterministic tests |
|---|---|
| Provider contracts | canonical text/tool/usage/error/stream mapping using fake fetch |
| Registry/config | validation, env references, v1 transform, secret redaction |
| Router | deterministic candidate rejection/selection/fallback decisions |
| Runtime | identity propagation, pre-route context profile, termination/result extraction |
| Budget | reserve/settle, retry/fallback charge, pre-tool rejection, deadline |
| Scoped tools | schema visibility equals executable allowlist |
| Executor | current `runAgentTurn()` behavior through a mock Provider |
| Orchestrator | retry/replan/checkpoint with production Executor and mock Provider |
| Trace | sequence, identity, usage, redaction, incomplete-sink behavior |
| E2E | explicit, budgeted real Provider run; never part of default offline suite |

No stage should simultaneously replace Provider transport, Agent loop, shared state, and benchmark runner. Each layer needs a compatibility adapter and an observable parity gate.

## 12. Risks

| Priority | Risk | Current evidence | Control / exit gate |
|---|---|---|---|
| P0 | Router chooses a model after context sizing | context/compaction precedes `model.next()` | resolve target before loop; later make compaction consume target capabilities |
| P0 | Executor performs a forbidden side effect before review | Reviewer checks `allowedTools` after execution | scoped registry and policy gate before `ToolDefinition.run()` |
| P0 | Provider retry plus Router fallback multiplies cost and requests | retry is hidden inside `postJsonWithRetries()` | one Runtime budget; per-attempt events/reservations; capped fallback |
| P0 | Resume duplicates mutating tools | checkpoint exists before step, no tool idempotency/result lookup | invocation ID, before/after checkpoints, result dedupe, serial first |
| P0 | Timeout stops waiting but not execution | no `AbortSignal` in model/tool request contracts | end-to-end signal propagation and cleanup confirmation |
| P1 | Cross-protocol fallback cannot replay history | adapters map thinking/snip/tool histories differently | capability/history compatibility filter; conformance fixtures |
| P1 | OpenAI-compatible is treated as identical to OpenAI | current config identifies protocol, not vendor quirks | explicit vendor profiles and capability overrides |
| P1 | Model identity differs from `modelName` used by compaction | free-form `modelName` is separate from adapter | use one `ResolvedModelSession` descriptor as the source |
| P1 | Provider errors leave Orchestrator in `executing_step` | executor call at `src/multi-agent/orchestrator.ts:236` has no local normalization | Production Executor always returns normalized result or Orchestrator catches/persists failure |
| P1 | Durable trace failure hides missing experimental data | loop intentionally swallows observer errors | in-memory collector plus `traceIncomplete` persisted state |
| P1 | Summary trace loses usage | response summarizer omits `usage` | v2 Provider events carry usage independently of message summary |
| P1 | Budget overshoots before next state-loop check | Multi-Agent checks aggregate after execution | preflight reservation at every model/tool boundary |
| P1 | State cannot support parallel Executors safely | no revision/CAS/lease; scheduler selects one step | defer parallelism; add revision, lease, and idempotent completion |
| P1 | Reviewer gives false confidence | only a subset of criterion types is implemented | complete deterministic evaluators; model review is supplemental |
| P2 | New config fragments existing config further | real-agent and planner configs are already separate | one versioned registry schema plus pure compatibility loaders |
| P2 | Trace payload leaks secrets or becomes too large | full messages/tool output can be sensitive | summary default, central redaction, content-addressed artifacts |

### 12.1 Maximum structural risk

The largest architecture-specific risk is placing dynamic routing entirely inside `ModelAdapter.next()`. That design looks minimally invasive but violates the current ordering of context sizing, compaction, and model invocation. It can cause invalid context assumptions, inconsistent token budgets, and non-reproducible fallback behavior.

The control is to route before entering the existing loop in Phase 9.2 and keep the target fixed for that `AgentRuntime.runTurn()`.

### 12.2 Maximum execution risk

The largest Multi-Agent execution risk is treating post-execution Reviewer checks as authorization. With a real Executor, a forbidden command, write, network request, or MCP side effect may already have occurred before review.

The control is a single scoped tool view used both to advertise schemas and to execute calls, with budget and policy checks before every side effect.

### 12.3 Final recommendation

The next implementation slice should be deliberately narrow:

```text
Identity + AgentEvent + BudgetManager
  -> BaseModelProvider + ProviderRegistry
  -> fixed-target ProviderModelAdapter
  -> AgentRuntime wrapping unchanged runAgentTurn()
  -> ProductionExecutorAgent behind an opt-in Multi-Agent flag
```

This sequence preserves the current CLI and Agent loop, turns existing adapters into reusable Provider infrastructure, and upgrades the existing Orchestrator without creating a fifth execution path. Dynamic per-call routing, model Reviewer, and parallel Executors should follow only after fixed role routing and serial real execution are traceable, budgeted, and checkpoint-safe.
