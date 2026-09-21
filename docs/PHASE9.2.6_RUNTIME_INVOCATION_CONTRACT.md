# Phase 9.2.6 Runtime Invocation Contract

Date: 2026-09-21
Repository: `D:\MiniCode\minicode-reproduction\source`
Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d`
Baseline regression: 77 suites / 515 tests passed

## 1. Problem

Identity, Trace, Budget, Permission, Provider Registry, and Model Router each
passed their isolated phase tests. The first composition audit nevertheless
found no value that crossed the complete `AgentRuntime -> Router -> Provider`
request boundary. A Provider call therefore could not be proven to belong to
the same task, run, session, and Agent as its Trace and Budget records.

The audit also found that `BudgetedModelAdapter` marked a call dispatched
immediately before `base.next()`. Every rejection was conservatively committed,
so its pre-existing `release()` branch was unreachable. The composition gate
could not demonstrate a real model reservation rollback.

## 2. Why Composition Failed

The individual modules shared an `AgentContext` only at their construction
roots:

- Trace copied task/run/session/Agent identity into its event envelope.
- Budget bound its ledger to the same AgentContext.
- Router selected physical model identity but its request contained only
  model, messages, and Tool descriptors.
- Provider and its Mock call log therefore had no Runtime correlation value.
- Budget supported `RESERVED -> RELEASED`, but the model adapter never selected
  that transition for an observable Provider rejection.

Unit correctness was not composition correctness. The missing values were at
the interfaces between already-correct modules.

## 3. RuntimeInvocationIdentity

`src/runtime/context/runtime-invocation-identity.ts` defines:

```ts
type RuntimeInvocationIdentity = Readonly<{
  task_id: string
  run_id: string
  session_id: string
  agent_id: string
}>
```

The value is strict, copied, frozen, deterministic JSON, and uses the existing
Runtime identifier grammar. `AgentRuntime` derives it once from its authoritative
`AgentContext`; no Router or Provider may generate an identity.

It does not replace `AgentIdentity`. `AgentIdentity` answers who executes and
also carries role/model-routing/capability description. Invocation identity is
the minimal correlation projection that answers which execution context owns a
request. It is run-scoped rather than a unique model-attempt ID. Within one run,
Budget `operation_id` and Trace `sequence` distinguish individual calls.

The contract also exports canonical serialization, deserialization, and an
exact AgentContext matcher. A routed adapter mismatch is rejected before
`RUN_STARTED`, turn accounting, or Provider dispatch. Legacy direct adapters
remain valid because they do not claim to be Router-managed.

## 4. Provider Contract

`ProviderModelRequest` now requires:

```ts
{
  model,
  messages,
  tools,
  invocation_identity
}
```

`createProviderModelRequest()` validates and freezes the identity along with
the existing detached request snapshot. Provider owns execution mechanics but
not identity creation. `MockModelProvider` records the normalized identity on
every request/stream call and exposes the last value through the read-only
`last_invocation_identity` getter.

The Mock also supports a deterministic offline `dispatch_failure`. It throws
`RuntimeInvocationDispatchError`, which means no accepted/billable model result
exists. This typed signal is narrower than an arbitrary Provider error.

## 5. Router Propagation

The propagation path is:

```text
AgentContext
  -> AgentRuntime.invocationIdentity
  -> ModelRouter.createModelAdapter(route, identity, tools)
  -> RoutedModelRequest.invocation_identity
  -> ProviderModelRequest.invocation_identity
  -> BaseModelProvider
```

`RoutedModelRequest.invocation_identity` is required. `ExplicitModelRouter`
normalizes and forwards it unchanged; selection still depends only on the
explicit route. A WeakMap binds the official routed adapter to its identity so
`AgentRuntime` can fail fast if a Router returns an unbound or mismatched
adapter. Router does not create, repair, or infer identity.

## 6. Budget Lifecycle

The invocation layer now has an explicit transient state machine:

```text
CREATED -> RESERVED -> DISPATCHING -> COMMITTED
                                  `-> DISPATCH_FAILED -> RELEASED
```

The Budget ledger remains the durable authority and keeps its smaller terminal
reservation model: `RESERVED -> COMMITTED | RELEASED`. No ledger schema or
Budget ownership changed.

`BudgetedModelAdapter` owns settlement:

- successful Provider result: commit actual usage, or an explicit estimate
  when usage is absent;
- typed definitive `RuntimeInvocationDispatchError`: release and rethrow the
  exact Provider error;
- arbitrary/ambiguous rejection: conservatively commit the reservation as
  `ESTIMATED`, because the Provider may already have accepted billable work;
- commit failure after a successful response: do not release; leave the
  reservation for reconciliation;
- release failure: surface both the dispatch and settlement errors rather than
  silently losing either.

Tool settlement is unchanged. This stage adds no retry, pricing, Router
fallback, or real Provider behavior. A released stable operation ID also
cannot redispatch automatically; existing reconciliation semantics block it.

## 7. Trace Integration

No duplicate nested identity and no Runtime Trace schema bump were needed.
`RuntimeEvent` v2 already contains the exact equivalent projection:

| RuntimeInvocationIdentity | Model RuntimeEvent |
|---|---|
| `task_id` | `task_id` |
| `run_id` | `run_id` |
| `session_id` | `session_id` |
| `agent_id` | non-null `agent_id` on model events |

Both `MODEL_REQUESTED` and `MODEL_RESPONDED` are emitted from the same
AgentContext that creates the Provider identity. Budget Trace facts additionally
record `RESERVED`, `COMMITTED`, or `RELEASED`. These remain best-effort Runtime
facts, not accounting authority and not Supervisor Evidence.

## 8. Test Results

All new tests are offline. They use only the deterministic Mock Provider,
in-memory Budget store, and in-memory Trace collector.

| Gate | Result |
|---|---|
| Before full suite | 77 suites / 515 tests passed |
| `npm run check` | Passed |
| `npm run lint -- --no-warn-ignored` | Passed |
| `test/runtime-invocation-contract.test.ts` | 12/12 passed |
| Complete MiniCode suite | 78 suites / 527/527 passed |

The 12 tests cover deterministic identity serialization, explicit lifecycle
transitions, AgentRuntime creation, Router request and stream propagation,
Provider recording, flat Trace equivalence, actual commit, definitive failure
release, ambiguous-failure conservative settlement, pre-admission mismatch
rejection, released-operation reconciliation, and unchanged legacy parity.

## 9. Remaining Risks

1. RuntimeInvocationIdentity is run/Agent correlation, not a unique attempt ID;
   attempt correlation still uses Budget operation ID and Trace sequence.
2. A future real Provider needs a trustworthy dispatch acknowledgement before
   using `RuntimeInvocationDispatchError`. Timeout/connection loss after remote
   acceptance must remain ambiguous and conservatively settled.
3. The default Budget store is in-memory. A process crash may leave a durable
   implementation with `RESERVED` work requiring reconciliation.
4. Budget ledger state is authoritative; Trace sink failure can omit a
   lifecycle fact without rolling back accounting.
5. Real Provider wrappers, retries, Router fallback, CLI rollout, and
   Supervisor transport remain outside this stage.

## 10. Next Step

After TypeScript, the 12 invocation-contract tests, and the complete regression
suite pass without reducing the 515-test baseline, re-enter
`PHASE9.2.6_RUNTIME_FOUNDATION_COMPOSITION_GATE`. That gate may now verify one
identity across Provider, Budget, and Trace and observe both commit and typed
release paths without changing the stable Agent kernel.

All three required gates passed: TypeScript, 12/12 focused offline tests, and
78 suites / 527/527 complete tests against the 77-suite / 515/515 baseline.
