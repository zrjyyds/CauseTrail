# Phase 9.2 Runtime Foundation Freeze

Date: 2026-09-21
Repository: `D:\MiniCode\minicode-reproduction\source`
Branch: `study/phase-8-real-agent-e2e`

## 1. Freeze Purpose

This freeze turns the reviewed Phase 9.1 architecture corpus and the completed
Phase 9.2 Runtime Foundation into one auditable Git baseline. It is not a new
feature phase. The baseline is intended to be the sole starting point for
Phase 9.3 real multi-model Runtime work.

The freeze includes the transport-independent Supervisor Integration Contract,
the Runtime Foundation implementation, deterministic offline fixtures and
tests, the successful composition gate, and the associated architecture and
evolution records.

## 2. Baseline Before Freeze

- HEAD: `b6a24a77ec9e8344952d11e71eb95105d20e728d`
- Branch: `study/phase-8-real-agent-e2e`
- Tracked modifications before inventory: none
- Phase 9 corpus before this freeze document: 75 untracked files
- Supervisor HEAD: `286029914b0cb9f821bf55a25eb7ad9db35e4f4c`
- Supervisor status: clean and unchanged

## 3. Included Phases

| Phase | Included result |
|---|---|
| 9.1 architecture/design | Baseline audit, multi-model plan and review, Runtime design, Integration review, Contract V1 |
| 9.2.1 Identity | `AgentIdentity`, `RunIdentity`, `AgentContext`, and contract mapping |
| 9.2.2 Trace | RuntimeEvent v2, run-scoped TraceCollector, and legacy dual write |
| 9.2.3 Budget | BudgetGrant, durable ledger seam, reservation/commit/release, and accounting facts |
| 9.2.4 Permission | PermissionContext, frozen Tool scopes, visibility filtering, and execution enforcement |
| 9.2.5 Provider/Router | Provider abstraction, deterministic Registry, explicit Router, and offline Mock Provider |
| 9.2.6 Invocation Contract | RuntimeInvocationIdentity propagation and explicit invocation settlement semantics |
| 9.2.6 Composition Gate | Real offline AgentRuntime composition and Single Agent parity, `PASS` |

## 4. Frozen Architecture

```text
AgentContext
  |-- AgentIdentity
  |-- RunIdentity
  `-- RuntimeInvocationIdentity (derived by AgentRuntime)
          |
          v
AgentRuntime
  |-- TraceCollector
  |-- BudgetManager
  |-- ScopedToolRegistry
  |-- ExplicitModelRouter
  |     `-- ProviderRegistry
  |           `-- BaseModelProvider
  `-- runAgentTurn() (unchanged stable kernel)
```

The managed model path has two explicit routing stages. Before admission, the
Router resolves the exact physical route and AgentRuntime validates the routed
invocation identity. Inside the admitted run, the kernel emits the model
request, Budget reserves capacity, the Router forwards the request to the
resolved Provider, and Runtime settles and traces the result. The managed Tool
path is visibility and permission evaluation, Tool Budget reservation, Tool
dispatch, settlement, and Runtime Trace. The composition gate verifies these
as one execution rather than as disconnected classes.

## 5. Frozen Ownership Boundaries

MiniCode Runtime owns:

- Runtime execution identity and invocation correlation;
- execution Trace and its health;
- actual Budget consumption, reservation, and settlement accounting;
- Tool visibility and execution-time permission enforcement;
- Provider registration and exact model resolution;
- the routing execution boundary and Provider dispatch lifecycle.

Supervisor owns:

- BudgetGrant policy and governance-level allocation;
- Evidence construction and the Evidence Ledger;
- Review and Revision governance;
- Human Review, validation, and Seal governance.

The shared Integration Contract owns cross-system identity, ArtifactRef,
Review/Revision, BudgetGrant, and common failure/status semantics. Runtime
Trace is a MiniCode execution fact stream; it is not Supervisor Evidence.

## 6. Composition Gate Result

Decision: **PASS**

The Retry V2 gate composes the real AgentRuntime facade, Identity, Runtime
Invocation Identity, Trace, Budget, scoped Tool Permission, Provider Registry,
explicit Router, Mock Provider, and Tool Runtime. Its 19 deterministic offline
tests verify Single Agent parity, identity propagation, permission and Budget
ordering, routing, Provider settlement, replayable Runtime facts, failure
isolation, and Contract projection readiness.

No new composition-level semantic drift was found. P012 is resolved, P013 was
not created, and there is no unresolved P0/P1 blocker.

## 7. Test Baseline

The frozen pre-commit regression baseline is:

- TypeScript: `npm run check` passes;
- lint: `npm run lint` passes;
- focused composition gate: 19/19 passes;
- related Runtime suites: 117/117 passes;
- complete MiniCode suite: 79 suites, 546/546 tests, 0 failures.

The same check, lint, and complete suite must pass from the staged corpus and
again after the freeze commit before this document can be treated as the Phase
9.3 baseline.

## 8. Known Non-Blocking Risks

The following deferred P2 risks are explicit and do not block this freeze:

- in-memory Runtime Trace event collection remains unbounded;
- Multi-Agent and Planner legacy traces are not yet unified;
- a crash-durable production BudgetLedgerStore is not implemented;
- Provider-internal physical retries are not completely observable;
- no Provider pricing engine exists;
- unified latency metrics are incomplete;
- detailed termination reason still partly depends on the legacy observer;
- dynamic routing, retry, and fallback policy are not implemented;
- Artifact storage/hash resolution and Supervisor transport remain future work.

These gaps must not be represented as capabilities already supplied by Phase
9.2.

## 9. Protected Legacy Behavior

This freeze preserves the following boundaries:

- `runAgentTurn()` and its Agent Loop semantics are unchanged;
- default CLI and TTY behavior are unchanged;
- existing Tool implementations are unchanged;
- MCP behavior and server code are unchanged;
- existing real Provider adapters are unchanged;
- Supervisor source and repository state are unchanged.

The Phase 9.2 facade remains opt-in. The freeze does not migrate the default
execution path or perform a real model request.

## 10. Next Phase

After the exact staged corpus is committed, the working tree is verified, and
the final 546/546 regression remains green, the only recommended next phase is:

`PHASE9.3_REAL_MULTI_MODEL_RUNTIME`
