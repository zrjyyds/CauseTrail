# Phase 9.2.3 Budget Implementation

Date: 2026-09-21
Repository: `D:\MiniCode\minicode-reproduction\source`
Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d`

## 1. Motivation

Phase 9.2.1 established immutable Runtime identity and Phase 9.2.2 established
identity-bound Runtime Trace. Neither prevents two concurrent operations from
both spending the same remaining capacity, makes retry consumption idempotent,
or preserves an outstanding reservation for reconciliation. Existing
`maxSteps`, Multi-Agent counters, and Live Planner counters are local controls;
they are not one authoritative run ledger.

This phase adds a transport-independent budget foundation above the stable
Agent Loop. It accepts the frozen Integration Contract V1 grant, performs
atomic accounting through a storage seam, and optionally wraps the model/tool
boundaries presented to `runAgentTurn()`. It does not add pricing, routing,
Provider integration, Supervisor transport, tool permission, or a production
persistence adapter.

## 2. Ownership Model

| Concern | Owner | Rule in this phase |
|---|---|---|
| Budget policy and allocation | Supervisor | Creates immutable Contract V1 `BudgetGrant`; MiniCode cannot enlarge or derive it |
| Actual execution consumption | MiniCode Runtime | `BudgetManager` is the authoritative source for consumed and reserved execution capacity |
| Atomic ledger persistence contract | MiniCode Runtime | `BudgetLedgerStore.transact()` serializes one ledger key; Trace is never accounting authority |
| Review/revision governance | Supervisor | A revision may receive a new derived grant, but cannot reset the root allocation lineage |
| Price discovery | Not implemented | Runtime records caller/provider-supplied cost observations only; it does not calculate prices |

`BudgetManager` is a Runtime service. It is not owned by an Agent, Provider, or
Trace collector. `AgentContext` remains an immutable identity value and does
not contain the mutable manager.

## 3. BudgetGrant Design

`src/runtime/budget/budget-types.ts` reuses
`BudgetGrantSchema` from Integration Contract V1 rather than defining a second
wire contract. `createBudgetGrant()` validates, copies, and deeply freezes the
fields Runtime consumes:

- `max_turns`
- `max_tool_calls`
- `max_input_tokens`
- `max_output_tokens`
- `max_cost` in USD micros
- `max_provider_attempts`
- `max_agent_attempts`
- `max_revisions`
- the optional absolute `deadline`

The grant is deterministic JSON and model-independent. There is no pricing
table or model-rate binding. Contract lineage fields (`root_grant_id`,
`allocation_sequence`, `allocated_before`, and parent acknowledgement fields)
remain intact so future transport admission can verify that a derived grant
did not amplify its root.

## 4. BudgetContext Design

`BudgetContext` is a frozen, serializable read model derived from the
authoritative ledger. It contains:

- task, run, Agent ID, and Agent role correlation;
- the immutable `budget_grant`;
- exact aggregate `consumed` and active `reserved` usage;
- per-dimension `remaining` capacity (`null` means that dimension is
  unbounded by this grant);
- active reservation IDs and ledger revision;
- deadline and blocked status plus concrete violations;
- accounting quality: `LOGICAL_PARTIAL` or `PHYSICAL_STRICT`.

It is intentionally not added to `AgentContext`. `AgentRuntime` holds an
optional `BudgetManager` beside `AgentContext` and `TraceCollector`; callers
obtain snapshots through `getContext()`/`remaining()`. This keeps identity
immutable and prevents a growing mutable service container.

## 5. BudgetManager Design

### Architecture audit and injection point

Before this phase, the managed path was:

```text
AgentContext + TraceCollector
        -> AgentRuntime
        -> legacyAgentTurnKernel(context, args)
        -> unchanged runAgentTurn(args)
        -> ModelAdapter.next / ToolRegistry.execute
```

The default CLI/TTY path still calls `runAgentTurn()` directly. The physical
model and tool boundaries are `src/agent-loop.ts` calls to
`args.model.next(...)` and `args.tools.execute(...)`; there was no shared
BudgetManager at either boundary.

The optional managed path is now:

```text
AgentContext + BudgetGrant + BudgetLedgerStore
        -> BudgetManager <------> TraceCollector (facts only)
        -> AgentRuntime.withBudget()
        -> BudgetedModelAdapter / budgeted ToolRegistry proxy
        -> unchanged legacyAgentTurnKernel
        -> unchanged runAgentTurn(args)
        -> original ModelAdapter / ToolRegistry
```

`AgentRuntime` is the minimum injection point because it already owns the
authoritative `AgentContext` and can replace only the argument adapters before
calling the unchanged kernel. No signature or statement in `runAgentTurn()`
was modified. With no manager attached, `withBudget()` returns the exact input
arguments and previous behavior is preserved.

### Ledger and store

`BudgetLedgerSnapshot` records identity/grant binding, revision, aggregates,
every reservation, and every direct consumption operation. Aggregates are
validated against their records during every parse. A stable `operation_id`
may be replayed only with byte-equivalent operation semantics and usage;
otherwise `BudgetOperationConflict` fails closed.

`BudgetLedgerStore` exposes `read()` and atomic per-key `transact()`. The
included `InMemoryBudgetLedgerStore` serializes concurrent mutations, exports
validated snapshots, and can be rehydrated to prove restart/idempotency
semantics. It is the offline reference implementation, not a claim of
process-crash durability. A production store must implement the same atomic
transaction boundary and durable acknowledgement before dispatch.

## 6. Reservation Model

The lifecycle is:

```text
request -> reserve -> durable transaction acknowledgement -> dispatch
        -> commit(actual)
        -> release(reason), only if dispatch/side effect did not occur
```

- `reserve()` atomically checks `consumed + reserved + estimate` and then
  subtracts the estimate from remaining capacity.
- `commit()` removes the reservation and adds actual usage. Actual usage may
  exceed the estimate because already-incurred consumption cannot be rolled
  back; the context is then blocked and rejects later work.
- `release()` removes an active reservation without consumption. A committed
  reservation cannot be released, and a released reservation cannot be
  committed.
- `reserve()` returns an acquisition receipt. Only `acquired: true` authorizes
  dispatch; a duplicate operation returns its existing record with
  `acquired: false`, so concurrent retry cannot execute twice. Managed
  adapters convert that condition into `BudgetReconciliationRequired` and
  block until the recorded result is recovered or reconciled.
- duplicate consumption/settlement calls are idempotent; reuse of an
  operation ID with different operation semantics fails closed.

Two concurrent reservations are serialized by the store transaction, so only
one can consume the last unit. Trace emission happens after the ledger
transaction and cannot authorize work.

The included model wrapper reserves the estimated input, the bounded output
remainder, and one visible provider attempt. Reserving the bounded remainder
is deliberately conservative because the legacy `ModelAdapter.next()` API
does not expose a request-local output cap. The tool wrapper reserves one tool
call. Once either underlying call is dispatched, a thrown error settles the
reservation conservatively rather than pretending that no external work
occurred.

> Phase 9.2.6 amendment: a model Provider may now return the typed
> `RuntimeInvocationDispatchError` only when no accepted/billable result exists.
> That definitive failure releases the model reservation. Ambiguous model
> failures and all existing Tool failures retain conservative settlement.

## 7. Consumption Semantics

| Fact | Accounting rule |
|---|---|
| Managed Agent turn | Atomically consumes one `turns` unit before the kernel is invoked |
| Logical model dispatch | Reserves input/output/one visible provider attempt, then commits provider-reported usage or deterministic estimates |
| Tool dispatch | Reserves and commits one `tool_calls` unit for each call presented to the original registry |
| Tokens | Provider usage is `ACTUAL`; absence of usage is recorded as `ESTIMATED` |
| Cost | Consumed only when a caller supplies `cost_amount_micros`; no price calculation occurs |
| Deadline | Checked at every reserve/consume admission and in every context snapshot |
| Known discrete fact | `consume()` performs one atomic check-and-consume transaction |

The default accounting quality is `LOGICAL_PARTIAL`. The current facade sees
logical `ModelAdapter.next()` calls, not retries hidden inside a Provider
adapter. It therefore does not claim `PHYSICAL_STRICT` accounting.

## 8. Retry Semantics

The following rules are frozen even where the associated retry/router systems
are not implemented in this phase:

| Retry source | Required budget behavior |
|---|---|
| Client/network replay of one operation | Reuse the stable `operation_id`; no duplicate consumption |
| Provider same-target retry | Every physical dispatch consumes one `provider_attempts` unit plus its actual tokens/cost from the same root ledger |
| Router fallback | Does not reset budget; each fallback dispatch consumes another provider attempt and actual usage |
| Agent retry | Consumes one `agent_attempts` unit in the same root ledger; it never creates a fresh full budget |
| Tool retry | Every physical tool dispatch consumes `tool_calls`; replay without dispatch reuses its operation ID |
| Supervisor revision | Supervisor issues a lineage-valid derived grant; accumulated root allocation is not reset or multiplied |
| Supervisor review retry | Supervisor-owned review accounting; never charged as MiniCode execution |

The current Provider API has no physical-attempt hook, Router fallback is not
implemented, and Agent/Supervisor retry orchestration is outside this phase.
Their counters are supported by the ledger and tested through explicit
operations, but only visible managed model/tool boundaries are automatically
wired. A future Provider Registry must surface every physical attempt before
`LOGICAL_PARTIAL` can become `PHYSICAL_STRICT`.

## 9. Trace Integration

Budget state remains in the ledger. `RuntimeEvent` v2 receives one optional,
strict `budget_metadata` fact on `STATE_CHANGED` events; no new broad event
union or Evidence field is introduced.

Actions are `RESERVED`, `COMMITTED`, `RELEASED`, `CONSUMED`, and `EXHAUSTED`.
The metadata contains only grant/operation/reservation IDs, a bounded usage
delta, remaining counters, optional accounting quality, and violations. The
event envelope supplies `task_id`, `run_id`, `session_id`, `agent_id`, and
`agent_role`. It never contains a prompt, tool output, Provider payload, price
table, or Evidence claim.

Ledger failure propagates and prevents dispatch. Trace construction/sink
failure remains best effort and cannot undo or replace an acknowledged ledger
mutation.

## 10. Failure Semantics

`BudgetExceeded` has:

- `code = BUDGET_EXHAUSTED`
- `execution_state = BLOCKED`
- `retryable = false`
- the stable operation ID and concrete violations

It is a Runtime control outcome, not proof that the task failed. When the
optional facade encounters it, open model/tool trace operations are closed as
cancelled/blocked, `RUN_COMPLETED` is `BLOCKED`, no `ERROR_OCCURRED` task-fault
event is fabricated, and the typed error is rethrown to the composition owner.

`BudgetReconciliationRequired` uses the same `BLOCKED` control treatment when
an operation ID already owns an active or terminal reservation. The facade
does not redispatch it without a recovered result; doing so would turn
idempotent accounting into an unlimited execution-budget bypass.

A post-dispatch overage is committed as actual usage and blocks later
admission. Budget exhaustion must not enter an automatic retry/fallback loop.

## 11. Test Results

All tests are pure offline tests; no Provider, network, MCP server, Supervisor,
or Docker process is used.

| Gate | Before | After | Result |
|---|---:|---:|---|
| TypeScript | passing | passing | `npm run check` passed |
| New Budget tests | 0 | 20 | 20/20 passed |
| Complete MiniCode suite | 454 | 474 | 75 suites, 474/474 passed |

The new tests cover grant validation, direct consumption and remaining values,
operation idempotency/collision, reserve, commit, release, concurrent atomic
reservation, typed exhaustion, deadline, post-dispatch overage, context and
ledger serialization, restart rehydration, identity association, bounded
Trace facts, optional model/tool facade accounting, pre-dispatch blocking,
safe completed-operation replay, and unchanged no-budget behavior.

## 12. Risks

| Risk / limitation | Current treatment |
|---|---|
| Default store is memory-backed | Atomic store interface, deterministic snapshot serialization, and rehydration are implemented; production crash-durable adapter remains required before enabling default Runtime budget enforcement |
| Provider-internal retry is invisible | Context is explicitly `LOGICAL_PARTIAL`; no claim of physical-attempt enforcement |
| Legacy model API has no output reservation parameter | Wrapper reserves the entire bounded output remainder; conservative and safe, but reduces concurrency |
| No pricing engine | Cost stays zero unless observed micros are supplied explicitly |
| External side effect and ledger commit cannot be one database transaction | Write-ahead reservation and stable operation ID preserve a pending record; future durable adapter/reconciliation must resolve crash ambiguity |
| Caller omits a stable turn operation ID across restart | In-process IDs are deterministic by sequence, but durable/replay callers must pass `AgentRuntimeTurnOptions.operation_id` |
| AgentRuntime remains a shadow path | Default CLI/TTY, legacy Multi-Agent/Planner budgets, tools, MCP, and Provider behavior are unchanged |

There is no test regression or unresolved implementation defect in the
offline foundation. Production persistence and physical Provider attempt
hooks are explicit later integration gates, not capabilities claimed here.

## 13. Next Step

All Phase 9.2.3 gates passed. The single next step is
**PHASE9.2.4_SCOPED_TOOL_PERMISSION_IMPLEMENTATION**: add role-scoped model
visibility and an execution-time permission gate around the existing Tool
Registry while reusing the same AgentContext, BudgetManager, and Runtime Trace
boundaries. Do not migrate the default CLI until the later Single Agent
compatibility composition gate passes.
