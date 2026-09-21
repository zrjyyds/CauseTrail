# Phase 9.2.6 Runtime Foundation Composition Gate

Date: 2026-09-21
Repository: `D:\MiniCode\minicode-reproduction\source`
Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d`
Branch: `study/phase-8-real-agent-e2e`
Regression baseline: 78 suites / 527 tests

## 1. Purpose

This gate verifies that the Phase 9.2 Runtime Foundation works as one managed
execution path rather than as a set of independently passing classes. The
offline composition path uses the real `AgentRuntime`, `AgentContext`,
`RuntimeInvocationIdentity`, `TraceCollector`, `BudgetManager`,
`ScopedToolRegistry`, `ProviderRegistry`, `ExplicitModelRouter`, and the
deterministic `MockModelProvider`.

The gate verifies shared identity, execution order, permission and Budget
enforcement, exact routing, Provider settlement, Trace completeness, replay of
observed facts, failure isolation, and Single Agent semantic parity. It does
not migrate the default CLI, call a real Provider, start MCP or Supervisor,
implement retries/fallback, or modify `runAgentTurn()` or Tool bodies.

## 2. Why the First Gate Was Blocked

The first composition attempt exposed P012: isolated module tests did not
prove a cross-module invocation contract.

1. Provider requests carried model, messages, and tools, but not the
   authoritative task/run/session/Agent correlation owned by AgentRuntime.
2. Model Budget accounting reserved before dispatch, but a Provider rejection
   could not reach a semantically safe release path. Treating every exception
   as releasable would undercount ambiguous, potentially billable requests.

Those were architecture blockers, not test-fixture gaps. The gate was stopped
instead of injecting identity directly into the Mock Provider, manipulating a
Budget ledger from the test, or fabricating Runtime events.

## 3. Resolved P012

The Runtime Invocation Contract now supplies the missing seams:

- AgentRuntime derives one immutable `RuntimeInvocationIdentity` from its
  authoritative `AgentContext`.
- `RoutedModelRequest` and `ProviderModelRequest` require that identity.
  Router forwards it; Provider neither creates nor repairs it.
- AgentRuntime rejects a routed adapter with mismatched identity before Trace,
  Budget, or Provider admission.
- `BudgetedModelAdapter` owns a model reservation through settlement.
  `RuntimeInvocationDispatchError` is the only signal that authorizes release;
  an ambiguous Provider error commits an estimate conservatively.
- Provider success followed by commit-store failure remains `RESERVED` for
  reconciliation. Replaying the same operation is blocked without a second
  Provider dispatch.

The Retry V2 focused suite exercises these rules through the real managed
path. It does not hand identity to Provider, call Provider directly, manually
mutate the ledger, or construct Runtime events in the test.

## 4. Integrated Runtime Architecture

```text
AgentContext
  |-- AgentIdentity + RunIdentity
  `-- RuntimeInvocationIdentity (derived once by AgentRuntime)
          |
          v
AgentRuntime.runRoutedTurn()
  |-- TraceCollector -------------------------- RuntimeEvent v2
  |-- BudgetManager --------------------------- authoritative ledger
  |-- ExplicitModelRouter
  |     `-- ProviderRegistry
  |           `-- MockModelProvider ----------- offline physical dispatch
  `-- runAgentTurn() -------------------------- unchanged kernel
          `-- ScopedToolRegistry
                |-- frozen visibility/execution predicate
                |-- Budgeted Tool wrapper
                `-- ToolRegistry / deterministic Tool body
```

The test harness adds recording wrappers around real boundaries, not substitute
implementations for the Runtime. Its timeline store observes the real Trace,
Budget, Router, Provider, and Tool transitions. The in-memory Budget ledger and
Mock Provider are the production-defined offline implementations already
intended for foundation testing.

## 5. Composition Execution Order

The observed code order differs slightly from the conceptual architecture
diagram and is documented as implemented.

### 5.1 Model path

```text
AgentRuntime derives RuntimeInvocationIdentity
  -> Router resolves the explicit physical route / creates routed adapter
  -> AgentRuntime validates routed identity
  -> RUN_STARTED / TASK_RECEIVED
  -> TURN consumption
  -> runAgentTurn emits model_request
  -> MODEL_REQUESTED
  -> MODEL_REQUEST Budget RESERVED
  -> Router request forwards identity
  -> Provider request receives identity
  -> Budget settlement
       success                    -> COMMITTED / ACTUAL
       definitive dispatch error  -> DISPATCH_FAILED -> RELEASED
       ambiguous Provider error   -> COMMITTED / ESTIMATED
       commit-store failure       -> remains RESERVED for reconciliation
  -> MODEL_RESPONDED
  -> loop continuation or RUN_COMPLETED
```

Explicit route resolution and routed-identity validation happen before run
admission. Consequently an identity mismatch, unknown Provider, unknown model,
unknown version, or ambiguous version produces no Runtime events, TURN
consumption, reservation, or Provider call. This pre-admission order is a
fail-closed property, not a missing Trace event.

`CREATED` and `DISPATCHING` are transient invocation states, while
`RESERVED`, `COMMITTED`, and `RELEASED` are durable ledger states. The
composition tests observe the real boundary ordering. The dedicated Runtime
Invocation Contract tests separately validate every explicit transient state
transition; this gate does not fabricate lifecycle events that the Runtime
does not emit.

### 5.2 Tool path

```text
model returns Tool request
  -> TOOL_CALLED
  -> ScopedToolRegistry resolves against its frozen snapshot
  -> permission check
       denied / unknown -> fail closed, no Tool reservation, no Tool dispatch
       allowed          -> continue
  -> TOOL_CALL Budget RESERVED
  -> underlying ToolRegistry dispatches Tool body
  -> Tool Budget COMMITTED
  -> TOOL_COMPLETED
  -> model loop continues or run terminates
```

Permission decides whether execution is allowed; Budget decides whether the
allowed execution has remaining capacity. A denied Tool can follow a billable
model request, so the model TURN/attempt remains consumed, but no Tool Budget
reservation or release is created.

## 6. Composition Harness

`test/support/runtime-foundation-composition-harness.ts` defines
`RuntimeFoundationCompositionHarness` with deterministic identities, clock,
Provider responses, tools, and Budget limits. It composes:

| Component | Harness use |
|---|---|
| `RuntimeContextFactory` / `AgentContext` | Creates one deterministic authoritative execution context |
| `TraceCollector` | Real collector with deterministic clock and optional real sinks |
| `BudgetManager` | Real reservation/consumption logic and ledger snapshots |
| `ScopedToolRegistry` | Real frozen visibility plus execution enforcement |
| `ProviderRegistry` | Real registration and exact model resolution |
| `ExplicitModelRouter` | Real explicit role/route selection and forwarding |
| `MockModelProvider` | Deterministic offline Provider with recorded physical calls |
| `AgentRuntime` | Real managed facade invoking the unchanged kernel |

The timeline ledger wrapper delegates atomic mutations to the real store and
records state changes after they occur. `FailModelCommitBudgetLedgerStore`
injects one store failure exactly at a real `RESERVED -> COMMITTED` mutation;
it does not edit the resulting ledger. `replayRuntimeEvents()` is a pure
ordered reduction of emitted events and never re-executes a model or Tool.

## 7. Single-Agent Parity

One deterministic Tool-use scenario is executed twice:

- legacy path: direct `runAgentTurn()` with a scripted `ModelAdapter` and
  ordinary `ToolRegistry`;
- composition path: `AgentRuntime.runRoutedTurn()` through Router, Registry,
  Mock Provider, scoped tools, Budget, and Trace.

The test compares the complete returned message sequence, Tool name/input,
Tool callbacks, and legacy `turn_completed.termination_reason`. The managed
path preserves the legacy final semantic result, Tool result, callback order,
and termination behavior. RuntimeEvent contents are intentionally not required
to equal the legacy Harness trace.

## 8. Identity Gate

For one managed run, the same `task_id`, `run_id`, `session_id`, and `agent_id`
are verified at all authoritative boundaries:

- `AgentContext` and AgentRuntime's derived invocation identity;
- `PermissionContext` and the scoped Tool context;
- Budget ledger identity;
- `RoutedModelRequest`;
- `ProviderModelRequest`;
- Mock Provider recorded call;
- model Runtime events.

Root lifecycle Runtime events intentionally have `agent_id: null` and
`agent_role: null`; they still carry the same task/run/session identity and do
not impersonate an Agent actor. A mismatched routed identity is rejected before
Trace, TURN accounting, reservation, or Provider dispatch.

## 9. Permission Gate

| Case | Result |
|---|---|
| Allowed Tool | The same scoped snapshot exposes the Tool to the model, permits execution, reserves Tool Budget, dispatches once, commits, and records `TOOL_COMPLETED/SUCCEEDED` |
| Explicitly denied Tool | `PermissionDenied`; no Tool reservation, no Tool body call, `STATE_CHANGED/BLOCKED` permission fact, `TOOL_COMPLETED/BLOCKED`, and `RUN_COMPLETED/BLOCKED` |
| Tool registered after scope creation | Existing scoped snapshot remains unchanged; the late Tool is neither visible nor executable, fails as `ToolNotFound`, and receives no Tool reservation |

Visibility and execution share the same immutable `ScopedToolRegistry`
snapshot. The test never filters schemas separately from the object that
enforces dispatch. Unknown and late-registered tools therefore fail closed.

## 10. Budget Lifecycle Gate

| Case | Observed authoritative settlement |
|---|---|
| Successful model invocation | `RESERVED -> Provider boundary -> COMMITTED/ACTUAL` |
| Definitive non-billable dispatch failure | `RESERVED -> Provider boundary -> RELEASED`; consumed and reserved Provider attempts return to zero |
| Ambiguous Provider failure | `RESERVED -> Provider boundary -> COMMITTED/ESTIMATED`; no release |
| Provider success plus commit-store failure | Reservation stays `RESERVED`; replay raises `BudgetReconciliationRequired` and does not redispatch |
| Permission denied | No Tool reservation and no synthetic release; earlier model/turn cost remains committed |
| Tool Budget exhausted | Permission passes, admission is `BLOCKED/EXHAUSTED`, and Tool body is not dispatched |
| Tool body returns failure | Tool capacity was actually used, so Tool reservation commits; Trace classifies the result as Tool failure rather than permission failure |

Budget ledger state remains the accounting source of truth. Budget Runtime
events are best-effort facts about that state and are not used to calculate or
repair ledger balances.

## 11. Router / Provider Gate

The route is explicit and versioned. AgentRuntime asks
`ExplicitModelRouter`, the Router resolves the exact registration through
`ProviderRegistry`, and the resulting `ProviderModelRequest` reaches the Mock
Provider with the original invocation identity.

Logical Agent routing identity and physical Provider model identity remain
separate:

- `RuntimeEvent.model_identity` records the Agent's logical routing profile;
- `RuntimeEvent.provider_model_identity` records the resolved Provider/model/
  version;
- Provider requests carry the physical model identity only in their `model`
  field and carry execution correlation separately in `invocation_identity`.

Unknown Provider, unknown model, unknown version, and version ambiguity all
fail before execution admission. There is no default Provider, "latest"
selection, or fallback.

## 12. Trace Gate

A successful Tool-use run naturally emits at least:

```text
RUN_STARTED
MODEL_REQUESTED
MODEL_RESPONDED
TOOL_CALLED
TOOL_COMPLETED
RUN_COMPLETED
```

The gate verifies strictly increasing run-local sequence numbers, unique and
deterministically stable event IDs for the same deterministic run, consistent
task/run/session/Agent identity, correct logical and physical model metadata,
permission-denial facts, and Budget lifecycle facts. Large Tool output is not
copied into Runtime Trace.

Replay is deliberately limited to reconstructing observed facts in sequence:
run start, model request/response, Tool request/result, blocked/failed facts,
and terminal status. It does not call the model again and is unrelated to
Badcase Replay.

A failing Trace sink does not change messages, Tool dispatch, or Budget
settlement. The in-memory event stream still closes successfully; after
`flush()`, `health().incomplete` is true and the sink error is reported.

## 13. Failure Matrix

| Failure | Owner | Expected Runtime state | Budget effect | Trace effect | Dispatch occurred? |
|---|---|---|---|---|---|
| Invocation identity mismatch | AgentRuntime | Pre-admission rejection | None | No run events | No |
| Unknown Provider/model/version or ambiguous version | Router / Registry | Routing rejection | None | No run events | No |
| Permission denied | ScopedToolRegistry | `BLOCKED` | Model/turn already committed; no Tool reservation or release | Permission fact, `TOOL_COMPLETED/BLOCKED`, `RUN_COMPLETED/BLOCKED` | Model yes; Tool no |
| Unknown or late-registered Tool | ScopedToolRegistry snapshot | `FAILED` / `ToolNotFound` | No Tool reservation | `TOOL_NOT_FOUND` failure fact | Model yes; Tool no |
| Budget exhausted | BudgetManager | `BLOCKED/BUDGET_EXHAUSTED` | Rejected Tool delta is neither consumed nor reserved | `EXHAUSTED`, terminal `BLOCKED` | Model yes; forbidden Tool no |
| Explicit non-billable dispatch failure | Provider invocation lifecycle | `FAILED` | Model reservation `RELEASED` | Failed model/run facts plus release fact | Provider boundary entered; no accepted/billable result |
| Ambiguous Provider failure | Provider invocation lifecycle | `FAILED` | Model reservation `COMMITTED/ESTIMATED` | Failed model/run facts plus estimated commit fact | Possibly; treated conservatively |
| Provider success plus commit failure | BudgetManager / ledger store | First run `FAILED`; replay `BLOCKED` for reconciliation | Remains `RESERVED`; never incorrectly released | Failure then reconciliation-blocked terminal fact | Once; replay does not redispatch |
| Trace sink failure | Trace subsystem | Execution result unchanged (`SUCCEEDED` in scenario) | Normal commits | In-memory events retained; health incomplete/error | Yes |
| Tool execution failure | Tool runtime | Tool fact `FAILED`; model may recover and run may succeed | Tool reservation `COMMITTED` | `TOOL_COMPLETED/FAILED`, distinct error code, no permission metadata | Yes |

## 14. Metric Readiness Matrix

| Metric | Current source | Ready? | Missing requirement |
|---|---|---:|---|
| Model calls | `MODEL_REQUESTED` count | Yes | None for managed calls |
| Tool calls | `TOOL_CALLED` count | Yes | Distinguish requested from dispatched when a consumer needs both |
| Tool failures | `TOOL_COMPLETED/FAILED` | Yes | None for managed calls |
| Permission denials | `permission_metadata.action=TOOL_PERMISSION_DENIED` | Yes | None for managed calls |
| Budget consumed | Authoritative Budget ledger/context | Yes | Durable store for crash recovery is outside this gate |
| Budget reserved | Authoritative Budget ledger/context | Yes | Durable store/reconciliation worker for production |
| Input tokens | Model reservation usage and accounting quality | Conditional | Real Provider must report usage; otherwise value remains estimated/unknown |
| Output tokens | Model reservation usage and accounting quality | Conditional | Real Provider must report usage; otherwise value remains estimated/unknown |
| Provider attempts | Budget `provider_attempts`; Mock call log for this gate | Partial | Real Provider-internal physical retry hooks are not exposed yet |
| Latency | No unified Runtime duration field | No | Monotonic start/end timing at the owning invocation boundary |
| Termination reason | `RUN_COMPLETED.status`; legacy observer has detailed reason | Partial | A bounded unified Runtime termination-reason field/projection |

The gate does not add fields merely to make this table green.

## 15. Contract Projection Readiness

| Contract boundary | Readiness | Current evidence |
|---|---|---|
| Identity fields | Ready | `toContractRunIdentity()` validates the same task/run/session/Agent ownership |
| ArtifactRef boundary | Partial | Runtime events allow validated references and avoid large payloads; storage, hashing I/O, and URI resolution are not implemented |
| Budget facts | Internal-ready / wire-pending | Authoritative Runtime ledger and bounded Runtime facts exist; no Supervisor transport/projection is added |
| Failure semantics | Partial | Runtime distinguishes permission, Tool, Budget, routing, dispatch, ambiguous Provider, and reconciliation outcomes; no complete `IntegrationFailure` mapper exists |
| Runtime event facts | Partial | V1 currently projects safe `run.started`, successful `tool.completed`, and successful `run.completed`; model and Budget facts remain internal |
| Evidence / Review / Seal | Intentionally absent | Supervisor owns these objects; Runtime Trace does not create them |

All current Runtime event projections set `evidence_candidate: false`. Runtime
Trace remains MiniCode observability and is not Supervisor Evidence.

## 16. Tests

`test/runtime-foundation-composition.test.ts` contains 19 deterministic offline
tests:

1. full managed Runtime pipeline;
2. direct-kernel versus managed Single Agent parity;
3. end-to-end identity propagation;
4. mismatched identity pre-admission rejection;
5. allowed visibility/execution snapshot;
6. denied Tool with no Tool Budget charge;
7. late-registered Tool fail-closed behavior;
8. successful model reservation and commit ordering;
9. explicit dispatch-failure release;
10. ambiguous Provider conservative accounting;
11. Provider success plus commit reconciliation;
12. Tool Budget exhaustion before dispatch;
13. logical versus physical model identity;
14. unknown/ambiguous route failures;
15. Trace ordering, stable event IDs, and replay;
16. Trace sink isolation and health;
17. Tool failure versus permission failure;
18. Integration Contract V1 projection readiness;
19. metric extraction readiness.

The tests use no network, real LLM, MCP server, Docker, Supervisor server, or
machine-specific absolute fixture path.

### Formal gate results

| Gate | Result |
|---|---|
| Before full suite | 78 suites / 527/527 tests passed |
| Focused composition test | 19/19 passed |
| `npm run check` | PASS (`tsc --noEmit`, zero errors) |
| `npm run lint` | PASS (`eslint src scripts test`, zero errors) |
| Related Identity/Trace/Budget/Permission/Provider/Invocation tests | 7 suites / 117/117 passed |
| Complete MiniCode suite | 79 suites / 546/546 passed |

The composition gate adds one suite and 19 tests. The complete result therefore
increases the baseline from 78 suites / 527 tests to 79 suites / 546 tests with
no existing-test regression.

## 17. Remaining Risks

- The default CLI/TTY still uses its established direct composition and does
  not opt into the Phase 9.2 facade.
- Real Providers need a trustworthy pre-acceptance dispatch signal before
  using `RuntimeInvocationDispatchError`; timeout after remote acceptance must
  stay ambiguous.
- Provider-internal physical retries are not yet individually visible to the
  Runtime Budget ledger or Trace.
- The default Trace and Budget stores are in memory. Production crash recovery,
  durable reconciliation, and retention remain future work.
- Trace memory growth, Multi-Agent/Planner Trace migration, and Badcase Replay
  are deliberately outside this gate.
- Artifact storage/hash verification, pricing, dynamic routing, Router
  fallback, and Supervisor transport remain unimplemented.
- Unified latency and detailed termination-reason metrics are not ready.

No new architecture-level composition problem was discovered, so P013 was not
created. All formal gates passed and there is no unresolved P0/P1 blocker.

## 18. Gate Decision

**PASS**

Identity, Runtime Invocation Identity, Trace, Budget, scoped Tool Permission,
Provider Registry, explicit Router, and Mock Provider compose through one real
offline `AgentRuntime` path. Single Agent business semantics remain equal to
direct `runAgentTurn()`. The focused, related, type, lint, and complete
regression gates all pass; D020 records the Composition Gate PASS decision.

## 19. Next Recommended Phase

All formal gates pass, no unresolved P0/P1 remains, and D020 is recorded. The
single next phase is:

`PHASE9.3_REAL_MULTI_MODEL_RUNTIME`
