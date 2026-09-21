# Phase 9.2.5 Provider Registry Model Router Foundation

Date: 2026-09-21
Repository: `D:\MiniCode\minicode-reproduction\source`
Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d`

## 1. Motivation

The stable Agent Loop consumes the small `ModelAdapter` interface, but the
application composition root still chooses and constructs a concrete adapter.
Provider protocol, model name, tool-schema binding, configuration, retry, and
HTTP lifecycle therefore meet at the same boundary. That is sufficient for a
Single Agent CLI, but it is not an explicit foundation for different Agent
roles, future Providers, deterministic model selection, Provider lifecycle, or
physical model-attempt metadata.

This phase adds a transport-independent Provider/Router layer beside the
existing adapters. The managed Runtime path can now obtain a `ModelAdapter`
from an explicit `ModelRouter`, while `runAgentTurn()` remains the stable
kernel. No real Provider is registered, no CLI migration occurs, and no
network, pricing, fallback, or intelligent routing behavior is introduced.

## 2. Current Model Architecture

### Current Model Flow

| Location | Function/class | Current responsibility |
|---|---|---|
| `src/index.ts` | `main()` | Reads `MINI_CODE_MODEL_MODE`, resolves configuration, builds the root ToolRegistry, and directly chooses one concrete adapter |
| `src/index.ts` | `createRealAgentAdapter(...)`, `new AnthropicModelAdapter(...)`, `new MockModelAdapter()` | Provider/protocol binding point for the default CLI |
| `src/real-agent/adapters.ts` | `createRealAgentAdapter()` | Selects Anthropic Messages, OpenAI Responses, or OpenAI Chat Completions adapter from configured protocol |
| `src/real-agent/adapters.ts`, `src/anthropic-adapter.ts` | concrete `ModelAdapter` classes | Construct Provider payloads, perform HTTP/SSE requests, parse responses, and return `AgentStep` |
| `src/agent-loop.ts` | `runAgentTurn()` | Emits legacy `model_request`, calls `args.model.next(...)`, consumes `AgentStep`, and drives tool/termination behavior |
| `src/runtime/agent-runtime.ts` | `AgentRuntime.runTurn()` | Optional identity/Trace/Budget/Permission facade; previously received a caller-created `ModelAdapter` |

The effective legacy call chain is:

```text
CLI main()
  -> concrete adapter construction (one adapter per CLI process/session flow)
  -> TTY or direct runAgentTurn()
  -> ModelAdapter.next()
  -> concrete Provider HTTP/SSE implementation
```

The Provider binding is therefore `src/index.ts`, the model session is the
long-lived adapter instance passed to TTY/direct execution, and the physical
kernel dispatch boundary is `args.model.next()` in `src/agent-loop.ts`.
Those files and behaviors are unchanged in this phase.

The new opt-in managed flow is:

```text
AgentRuntime.runRoutedTurn()
  -> ExplicitModelRouter
  -> ProviderRegistry.resolveModel()
  -> BaseModelProvider.request()/stream()
  -> Routed ModelAdapter
  -> unchanged runAgentTurn()
```

## 3. Provider Abstraction

`src/runtime/provider/base-model-provider.ts` defines
`BaseModelProvider`. Its surface is deliberately narrow:

- `request()` performs one non-streaming physical model invocation;
- `stream()` performs one streaming physical model invocation and yields only
  text deltas plus one terminal `AgentStep`;
- `metadata()` declares Provider identity, lifecycle version, and registered
  models;
- `capabilities()` describes the declared capability of an exact model;
- `dispose()` releases Provider-owned resources and is called by the Registry.

Provider owns how a model is invoked. It does not decide when the Agent needs a
model, select an Agent role, plan tasks, grant tool permission, allocate or
calculate Budget, generate Supervisor Evidence, or govern review.

`ProviderModelRequest` contains only the resolved physical `ModelIdentity`, the
model-visible message snapshot, and a detached tool-descriptor visibility
snapshot. It has no executable Tool body, API key, high-level policy, Budget
manager, Permission manager, Trace collector, or Supervisor object. In strict
mode the descriptor snapshot is built from the same `ScopedToolRegistry` used
for execution, so Provider cannot widen Permission.

> Phase 9.2.6 amendment: the request now also requires one immutable
> `invocation_identity` copied from `AgentRuntime`. This is bounded correlation
> metadata, not policy or a Runtime service; Provider must forward/record it and
> must never generate it.

## 4. Model Identity

The Provider module defines an immutable, serializable physical
`ModelIdentity`:

```text
provider_id
model_id
model_version
```

All three fields are required and bounded, control-character-free identifiers;
`provider_id` additionally uses the Runtime identifier grammar, while model
names and versions retain common Provider characters such as `/` and `+`. A
stable version is required so Registry resolution never silently means
"latest". Creation and JSON round-trip validate, normalize, and freeze the
object.

Phase 9.2.1 already used the name `ModelIdentity` for the logical routing intent
inside `AgentIdentity` (`routing_profile` and optional `preferred_target_id`).
That object is intentionally retained for compatibility and is still carried
by Runtime events as `model_identity`. The new Provider module exports its
physical type as `ModelIdentity`; the aggregate `src/runtime/index.ts` export
aliases it to `ProviderModelIdentity`. This prevents a silent semantic merge:

| Value | Meaning |
|---|---|
| `AgentIdentity.model_identity` | Logical Agent routing intent; it does not claim an actual Provider attempt |
| `ProviderModelIdentity` | Exact Provider/model/version selected for a physical dispatch |

Capability and limit data live beside identity in `ModelRegistration`, so
future metadata can evolve without putting credentials or mutable Provider
state into identity.

## 5. Provider Registry

`ProviderRegistry` is an in-process, deterministic registry with no discovery
or network behavior. It supports:

- `registerProvider()` with duplicate Provider/model and metadata validation;
- `getProvider()` with a typed unknown-Provider failure;
- `listProviders()` sorted by `provider_id`;
- `resolveModel()` by Provider, model, and optional model version;
- deterministic lifecycle disposal, once per Provider, sorted by Provider ID.

If more than one version of a model is registered, omitting `model_version`
fails as ambiguous instead of picking a version. Registration snapshots and
freezes metadata. The Provider's `metadata().models[].capabilities` and
`capabilities(model)` result must agree, so two capability truths cannot enter
the Registry.

Disposal attempts every registered Provider and reports combined failures. A
disposed Registry rejects lookup and registration; disposal itself is
idempotent.

## 6. Capability Metadata

`ModelCapability` contains only descriptive facts:

| Field | Meaning |
|---|---|
| `chat` | Model accepts the chat request shape |
| `stream` | Provider/model supports the streaming surface |
| `tool_calling` | Model can return tool calls |
| `vision` | Model accepts vision input in a future compatible request shape |
| `context_window` | Positive known token capacity, or `null` when unknown |

Capability metadata is validated and frozen. It is not probed automatically,
does not grant tool permission, and does not choose a route. Unknown values are
represented explicitly; the Runtime does not invent a context limit.

## 7. Router Design

`ModelRouter` exposes `select`, `request`, `execute`, `stream`,
`routeForAgent`, and `createModelAdapter`. `ExplicitModelRouter` is the only V1
implementation. It accepts an explicit `{ provider_id, model_id,
model_version? }` route or a caller-supplied role binding. There is no default
Provider, fuzzy lookup, fallback, price/latency optimizer, or AI-based routing.

| Component | Responsibility |
|---|---|
| `AgentRuntime` | Decides when to enter the Agent kernel and when a model call is needed |
| `ModelRouter` | Selects one explicitly configured Provider/model and exposes it as a kernel-compatible adapter |
| `ProviderRegistry` | Owns registered Provider/model metadata, exact lookup, and Provider lifecycle |
| `BaseModelProvider` | Executes one request or stream against the selected model |
| `BudgetManager` | Authoritatively accounts the visible invocation; never selects or executes a model |
| `ScopedToolRegistry` | Controls tool visibility/execution; a model Provider is not a Tool |

Role bindings are an immutable partial map from the existing `assistant`,
`supervisor`, `executor`, and `reviewer` roles to explicit routes. No role has
an implicit model. A missing role binding fails closed; a caller may instead
supply an explicit route for that turn.

## 8. Runtime Integration

`AgentRuntime` accepts an optional `ModelRouter` as a fifth constructor
dependency and adds `runRoutedTurn()`. That method:

1. uses the caller route or the Agent-role binding;
2. asks the Router for a kernel-compatible `ModelAdapter` using the supplied
   Tool visibility snapshot;
3. constructs that adapter inside the Phase 9.2.4 scoped-model factory when a
   `ScopedToolRegistry` is supplied;
4. delegates to the existing `runTurn()` facade;
5. reaches the unchanged `legacyAgentTurnKernel` and `runAgentTurn()`.

The compatibility `runTurn(args.model)` path remains available and unchanged.
The default CLI does not construct a Registry/Router and continues using its
existing model mode. Tool dispatch, Permission ordering, MCP hydration,
message semantics, callbacks, and return values are unchanged.

## 9. Trace Integration

The existing internal `RuntimeEvent` schema keeps
`model_identity` as logical Agent routing intent and adds the optional,
bounded `provider_model_identity` for the exact physical target. On a
Router-created adapter, both `MODEL_REQUESTED` and `MODEL_RESPONDED` carry:

- task, run, session, Agent ID, and Agent role from `AgentContext`;
- logical routing identity from `AgentIdentity`;
- actual `provider_id`, `model_id`, and `model_version` selected by the Router.

Legacy/direct adapters do not fabricate `provider_model_identity`; the field is
absent. It is valid only on model events. This metadata is a MiniCode Runtime
fact, not an Integration Event or Supervisor Evidence, and contains no prompt,
response body, credential, or price.

## 10. Budget Integration

The existing `BudgetedModelAdapter` remains outside the routed adapter in the
managed facade. Consequently one explicit Router dispatch consumes one
`provider_attempts` unit and commits Provider-reported input/output token usage
when present. The Router and Provider do not calculate price and do not write
the Budget ledger directly.

If a Provider does not report usage, its returned `AgentStep.usage` remains
absent; Router does not invent token values. The pre-existing Budget adapter
may conservatively estimate the visible request for admission/accounting and
labels that settlement `ESTIMATED`, never `ACTUAL`. Monetary cost remains zero
unless a future trusted observation supplies it. There is no Provider retry or
Router fallback in this phase, so one logical call equals one physical mock
attempt. Future retries must each reserve and consume another attempt from the
same root grant before dispatch.

## 11. Mock Provider

`MockModelProvider` is a deterministic offline implementation of
`BaseModelProvider`. It has validated static model registrations, scripted
`AgentStep` responses, optional scripted stream chunks, an immutable call log,
and idempotent disposal. When its response script is exhausted it repeats the
last response deterministically. It performs no HTTP, Provider SDK, MCP,
Docker, environment-secret, or filesystem operation.

The mock exists only to verify Registry, Router, Runtime, Trace, streaming, and
Budget composition. It is not connected to the default CLI and is not a real
Provider integration.

## 12. Test Results

All new tests are pure offline tests. No real Provider, network, MCP server,
Supervisor process, or Docker process is used.

| Gate | Before | After | Result |
|---|---:|---:|---|
| TypeScript | passing | passing | `npm run check` passed |
| Lint | passing | passing | `npm run lint -- --no-warn-ignored` passed |
| New Provider/Router tests | 0 | 16 | 16/16 passed |
| Complete MiniCode suite | 499 | 515 | 77 suites, 515/515 passed |

The 16 new tests cover physical identity serialization, capability validation,
deterministic registration/listing, duplicate and unknown Provider failures,
exact/ambiguous/unknown model lookup, explicit routing and role bindings,
offline request and streaming execution, capability enforcement, lifecycle
disposal, AgentRuntime parity, actual model Trace metadata, unchanged legacy
Trace behavior, existing Budget integration, unknown usage preservation, and
missing-Router failure.

## 13. Risks

| Risk / limitation | Current treatment |
|---|---|
| Default CLI still constructs concrete adapters | Deliberate strict-limit boundary; CLI behavior cannot change in this phase |
| Existing real adapters do not implement `BaseModelProvider` | No real Provider integration is claimed; adapters remain untouched until a dedicated migration phase |
| Phase 9.2.1 logical and Phase 9.2.5 physical identities could be confused | Separate types and separate RuntimeEvent fields; aggregate export uses `ProviderModelIdentity` |
| Registry is process-local | Deterministic lifecycle only; no discovery, dynamic refresh, or distributed registry claim |
| Router has no retry/fallback | Explicit single-target selection only; avoids hidden attempt and Budget amplification |
| Provider usage may be unavailable | Absence stays unknown at Provider/Router; Budget estimates are explicitly labeled `ESTIMATED` |
| Role binding does not grant tools | Permission remains independently enforced by `ScopedToolRegistry` |
| Streaming Provider violates terminal-event protocol | Routed adapter fails with typed `ProviderProtocolError`; it does not synthesize a completion |

There is no unresolved P0/P1 in the offline foundation. Default CLI migration,
real Provider wrappers, physical retry hooks, and durable Registry
configuration are explicit later gates, not capabilities claimed here.

## 14. Next Step

All Phase 9.2.5 gates passed. The single next step is a separately scoped
**Runtime Foundation composition gate**: compose Identity, Trace, Budget,
Permission, Registry, and explicit Router in one offline Single Agent bootstrap
and prove parity before changing the default CLI or adding any real Provider.
