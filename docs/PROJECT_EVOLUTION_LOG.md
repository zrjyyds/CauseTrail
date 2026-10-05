# Project Evolution Log

## Phase 9 - MiniCode/Supervisor Integration Contract V1 Freeze

Date: 2026-09-20
Contract: `minicode-supervisor-integration/v1`
Scope: types, schema, semantics, golden fixtures, and offline conformance only

### Problem Register

#### P001 - Trace vs Evidence

**Symptom**

MiniCode has multiple trace/event formats while Supervisor has review-input
files and a formal Evidence Ledger. Event-like records could be treated as if
they were verified acceptance evidence.

**Root Cause**

Observability, execution artifact, evidence-candidate, formal Evidence, and
sealed governance history previously lacked a frozen cross-system boundary.

**Risk**

Unverified or secret-bearing telemetry could satisfy a criterion, overflow a
review payload, or enter a seal package without integrity validation.

**Decision**

Keep internal Runtime Trace, `RuntimeEventEnvelope`, `ArtifactRef`,
Supervisor Evidence, and formal ledger events as separate types. Promotion
requires an allowlisted relative path and Supervisor hash/size verification.

**Implementation**

- Added bounded `RuntimeEventEnvelope` with a closed integration taxonomy.
- Added an evidence-candidate allowlist.
- Added content-addressed `ArtifactRef`; large payloads remain out-of-line.

**Verification**

- `valid_runtime_event` accepts an artifact-producing evidence candidate.
- The same marker on `budget.acknowledged` is rejected.
- `hash_mismatch` returns `HASH_MISMATCH`.

**Lesson**

Correlation makes telemetry useful; verification and governance authority make
an artifact Evidence. Naming both “event” does not make them interchangeable.

#### P002 - Execution / Review / Seal semantic confusion

**Symptom**

`COMPLETED`, `APPROVED`, and `SEALED` can be flattened into one apparent
success state.

**Root Cause**

Execution lifecycle, review verdict, business acceptance, and immutable
governance closure describe different facts but overlap in everyday wording.

**Risk**

A completed candidate could be reported as approved, approval as sealed, or a
sealed failure history as successful execution.

**Decision**

Use independent Execution, Review, and Seal axes. Preserve
`WAITING_HUMAN`/`REJECTED` review semantics and explicit projections.

**Implementation**

- Added distinct state enums and transition helpers.
- Allowed `COMPLETED -> RUNNING` only for an unsealed revision.
- Made `SEALED -> UNSEALED` illegal while allowing child-run creation.

**Verification**

Offline tests accept `COMPLETED + PENDING + UNSEALED` and
`COMPLETED + APPROVED + UNSEALED`, reject contradictory non-terminal/unapproved
sealed combinations, reject sealed mutation, and allow a new child.

**Lesson**

One external status may summarize a workflow, but authoritative lower-level
axes must remain available and must never be overwritten by that projection.

#### P003 - Cross-system identity collision

**Symptom**

MiniCode and Supervisor both use task/run/job/loop terms and could generate two
unrelated IDs for one semantic execution or attach a valid review to the wrong
candidate.

**Root Cause**

There was no shared creator/authority table or request/result equality rule.

**Risk**

Evidence, cost, revision, and seal history could be attributed to the wrong
task/run, making audit and resume unsafe.

**Decision**

Assign one creator per field: Supervisor owns admitted `task_id` and accepted
`review_id`; MiniCode owns `run_id`, `session_id`, Agent identity, and
child `parent_run_id` assignment. Supervisor validates and records MiniCode
run identity without regenerating it.

**Implementation**

- Added `AgentIdentity`, `RunIdentity`, and `IDENTITY_OWNERSHIP`.
- Required task/run/artifact correlation and decision/request equality.
- Added semantic rejection for unknown runs and stale revisions.

**Verification**

`valid_identity`, ownership tests, `unknown_run`,
`stale_revision`, and decision mismatch tests pass offline.

**Lesson**

Mapping two same-named IDs after the fact is weaker than choosing one authority
before either side persists state.

#### P004 - Non-idempotent review retry

**Symptom**

A lost response, network retry, client retry, or Supervisor restart can submit
the same candidate twice and create two reviewer turns.

**Root Cause**

Current Supervisor `start_review` generates a new random job each time, marks
the operation non-idempotent, and does not rehydrate in-memory job ownership.

**Risk**

Duplicate cost, conflicting decisions, ambiguous governance history, and an
unsafe retry loop.

**Decision**

MiniCode persists one `request_id` plus a deterministic key based on
`task_id + run_id + revision_no + review_stage`. Supervisor must durably map
the key and canonical request digest to one `review_id`. Same payload is a
no-op; different payload under the key is a collision.

**Implementation**

- Added canonical JSON/SHA-256 request digest.
- Added stable key generation and NEW/DUPLICATE/COLLISION classification.
- Enforced the canonical key at request, replay, and decision boundaries.
- Kept the helper storage-neutral; no transport or durable store was added.

**Verification**

`duplicate_review_request` is serialized/deserialized to simulate restart and
returns the same `review_id`; changed payload under the same key is rejected,
and an alternate forged key cannot create another logical review.

**Lesson**

Retry safety is a durable business invariant, not an HTTP/MCP hint and not an
in-memory cache optimization.

#### P005 - Multi-layer retry budget amplification

**Symptom**

Provider retry, Router fallback, Agent retry, review retry, and Supervisor
revision can each appear to own a fresh limit.

**Root Cause**

Existing counters are local to different runtime/experimental paths and no
shared immutable grant bound all physical execution attempts.

**Risk**

Token, cost, tool, and latency consumption grows multiplicatively even though
each individual layer appears within its local maximum.

**Decision**

Supervisor issues an immutable root-bounded execution allocation. MiniCode is
the actual execution accounting source. Provider/fallback/Agent attempts
accumulate in the same grant; a revision or sealed child requires the next
grant in one linear, non-overlapping root allocation chain. Supervisor must
durably bind every task/run to one root and compare-and-advance one current
head, so restart or racing requests cannot create a second root/sibling.

**Implementation**

- Added `BudgetGrant`, cost micro-units, deadline, and attempt dimensions.
- Added immutable root ceiling, allocation sequence, cumulative reservation,
  and persisted parent usage acknowledgement fields.
- Added a Supervisor-owned offline allocation-ledger state/reducer with unique
  run/root binding, exact-duplicate handling, and root head revision cursor.
- Made the reducer validate untrusted ledger/grant schema inputs internally;
  schema-invalid capacity cannot reach persisted admission state.
- Added cross-index consistency validation so partial/corrupt rehydrated state
  cannot return a false duplicate or advance a lineage.
- Replays run admission across the full root lineage so a forged sealed-child
  `A -> B -> A` history cannot reuse an old run after restart.
- Required initial unique insert and derived atomic compare-and-swap on the
  persisted head/revision; no database or transport was implemented.
- Reject sibling allocation sequences, root-ceiling changes, cumulative
  over-allocation, and deadline extension.
- Did not add a pricing engine or connect existing runtime counters.

**Verification**

The offline combined-attempt case exceeds both
`max_provider_attempts` and `max_cost`; a derived grant without a parent is
schema-invalid, a bounded linear child is accepted, and sibling/deadline/root
ceiling amplification is rejected. A locally schema-valid second root is
rejected by the durable state model, and after one child advances the head a
racing sibling is rejected as stale. Replaying a grant against a partial state
with missing lineage/run binding fails closed instead of returning duplicate.
A structurally complete rehydrated ledger containing `A -> B -> A` is also
rejected as an invalid root lineage.

**Lesson**

Separate retry counters do not form a budget. Every physical attempt needs one
root allocation lineage and one actual accounting path.

### Architecture Decision Register

#### D001 - Keep Trace and Evidence separate

**Decision:** Internal Runtime Trace remains MiniCode observability.
`RuntimeEventEnvelope` is a selected integration projection.
`ArtifactRef` becomes formal Evidence only after Supervisor verification.

**Reason:** Trace volume/trust/redaction and governance evidence integrity have
different owners and guarantees.

**Consequence:** Evidence promotion is explicit; no trace-only acceptance.

#### D002 - Runtime owns execution budget accounting

**Decision:** Supervisor provides policy/grants; MiniCode Runtime is source of
truth for actual execution-side turns, tools, tokens, attempts, and cost
observations.

**Reason:** Only MiniCode observes all physical execution retries/fallbacks and
tool dispatches.

**Consequence:** Supervisor reviewer usage, when implemented, remains
Supervisor-observed and cannot be attributed as MiniCode execution usage.
Execution grant descendants share one immutable root ceiling and allocation
lineage. Supervisor persists allocation uniqueness/head state; MiniCode alone
persists authoritative physical consumption.

#### D003 - Runtime owns enforcement of tool permission

**Decision:** MiniCode Scoped Permission/Tool Runtime enforces before side
effects. Supervisor may express policy but cannot bypass or replace the gate.

**Reason:** Post-execution review cannot prevent an irreversible side effect.

**Consequence:** Governance controls are never exposed as ordinary model tools.

#### D004 - Use a transport-independent ReviewPort contract

**Decision:** Freeze `ReviewPort.review(ReviewRequest): ReviewDecision` as a
logical boundary. Defer MCP/HTTP drivers.

**Reason:** Current MCP input is path-bound, narrow, non-idempotent, and not the
complete governance workflow.

**Consequence:** Offline semantics can stabilize before deployment choices.

#### D005 - Keep repositories independent for V1

**Decision:** MiniCode and Supervisor remain separate repositories. The V1
contract and canonical fixtures live in MiniCode; future Supervisor tests
consume a version/digest-pinned corpus.

**Reason:** This preserves native baselines, ownership, and deployment
isolation.

**Consequence:** Fixture compatibility and drift checks are mandatory; there is
no direct TypeScript source import into Supervisor.

#### D006 - Sealed run is immutable; continuation uses a child run

**Decision:** An unsealed ordinary review revision can append to the same run.
`FINAL_VALIDATION` revision and all work after `SEALED` use a new child
`run_id`; a sealed parent is never reopened.

**Reason:** This matches Supervisor's no-outgoing-transition seal and preserves
audit history.

**Consequence:** Lineage metrics span run IDs, and child admission must verify
parent existence/integrity without modifying parent bytes.

### Phase Status

The Contract V1 definition has no unresolved P0/P1 semantic decision. Current
Supervisor request deduplication/restart recovery and sealed-parent admission
remain explicit future transport-readiness implementation gates; this phase
does not claim that those runtime capabilities already exist.

## Phase 9.2.1 - Runtime Identity Implementation

Date: 2026-09-20
Scope: Agent identity, run/task/session correlation, immutable Runtime context,
and a shadow compatibility facade only

### Problem Register

#### P006 - Identity injection boundary

**Problem**

The stable `runAgentTurn(args)` kernel has no task/run/session/Agent identity,
while CLI/TTY, evaluation code, and tests call it directly. Adding identity to
the kernel signature or inferring it from messages would either break existing
callers or conflate unrelated lifecycles.

**Context**

The CLI/Session layer already owns `session_id`; Contract Admission owns a
governed `task_id`; MiniCode Runtime must create the physical `run_id` and
Agent instance `agent_id`. Phase 9.2.1 must keep default Single Agent behavior,
Session JSONL, Agent Loop semantics, tools, permissions, and MCP unchanged.

**Risk**

A broad injection can silently change default execution behavior. A weak
injection can instead create duplicate IDs below the composition boundary,
treat `session_id` as `run_id`, lose correlation on retry, or let mutable
identity leak between concurrent future Agents.

**Decision**

Add an immutable `AgentContext` and make `RuntimeContextFactory` the only
Phase 9.2.1 boundary that fills missing Runtime-owned `run_id`/`agent_id`.
Receive `task_id` and `session_id` from their authority unchanged. Carry the
context through a shadow `AgentRuntime` facade whose legacy adapter invokes
the existing `runAgentTurn(args)` without changing its signature or behavior.
Keep all current CLI/TTY/evaluation callers on their existing direct path.

**Verification**

Offline tests prove default identity, deterministic uniqueness, explicit ID
propagation, deep immutability, serialization, facade context propagation,
Contract V1 projection, child lineage, and direct/facade message parity. The
TypeScript check and complete regression suite are recorded in
`docs/PHASE9.2.1_IDENTITY_IMPLEMENTATION.md`.

**Lesson**

Identity belongs at a composition boundary above a stable execution kernel.
An explicit context value preserves correlation and future extensibility
without turning conversation messages or global ambient state into authority.

### Architecture Decision Register

#### D007 - MiniCode owns Runtime execution identity

**Decision:** MiniCode `RuntimeContextFactory` owns generation of `run_id` and
`agent_id`. Task admission supplies `task_id`; the MiniCode Session owner
supplies `session_id`; Supervisor later supplies `review_id`. A supplied
persisted ID is validated and propagated rather than replaced.

**Reason:** MiniCode is the system that starts and observes the physical
execution and Agent instance. One authority per identity meaning prevents the
two repositories from creating unjoinable aliases.

**Consequence:** Missing Runtime-owned IDs may be generated only at the context
factory. The default CLI is not migrated in this phase. Contract V1 receives a
pure projection with `assistant -> SINGLE`; Runtime-only `model_identity` and
`capabilities` do not become implicit wire fields or governance permissions.

### Phase Status

No Agent Loop, CLI, Session, tool, MCP, Provider, routing, Trace, budget, or
Supervisor transport behavior was changed. Phase completion remains gated on
the TypeScript check, new offline Identity tests, and the full MiniCode
regression suite. All gates passed: TypeScript check, 10/10 Identity tests, and
73 suites / 439/439 full tests against the 72-suite / 429/429 baseline.

## Phase 9.2.2 - Runtime Trace Dual Write

Date: 2026-09-20
Scope: Identity-bound internal Runtime events, an in-memory run-scoped
collector, and dual write at the shadow AgentRuntime boundary

### Problem Register

#### P007 - Trace ownership boundary

**Problem**

MiniCode has useful Harness, Multi-Agent, and Live Planner traces, but they
have different schemas, identity coverage, producers, and consumers. Treating
one legacy stream as the universal Runtime record, or exporting every internal
event as Supervisor Evidence, would erase ownership and trust boundaries.

**Context**

Phase 9.2.1 added one immutable `AgentContext` above the stable Agent Loop.
Harness v1 is callback-driven and best effort; Multi-Agent owns a StateStore
JSONL stream; Live Planner owns a separate callback schema. The current CLI,
tools, MCP, Session, and those legacy consumers must remain unchanged while a
common Runtime envelope is introduced.

**Risk**

A broad replacement can break evaluators and golden readers. A weak adapter
can fabricate task/Agent identity, leak prompts or large tool results, let a
trace sink fail the task, or allow an unverified telemetry fact to bypass the
Supervisor Evidence Ledger.

**Decision**

MiniCode Runtime owns internal `RuntimeEvent` v2 and a run-scoped
`TraceCollector`. The Phase 9.2.1 `AgentRuntime` facade composes the caller's
unchanged legacy observer with a bounded Agent Loop bridge; root lifecycle
events go only to v2. Collection is best effort and reports incomplete health
without changing kernel results. Multi-Agent and Planner remain on their
legacy paths until their composition roots receive the authoritative shared
identity; no identity is generated inside a trace producer.

**Verification**

Offline tests prove immutable event creation, identity propagation, run-local
ordering, deterministic export, bounded/redacted mapping, direct/facade
message parity, unchanged Harness v1 schema/reader behavior, non-blocking
ordered sink delivery, observer/sink fault isolation, event/status semantics,
failed model/tool/run closure, original-error preservation, ArtifactRef
binding, and fail-closed Contract projection. Type checking and full regression
results are recorded in `docs/PHASE9.2.2_TRACE_DUAL_WRITE_IMPLEMENTATION.md`.

**Lesson**

Unification starts with a shared envelope and identity-owning composition
boundary, not by renaming unrelated JSONL files. Observability must remain
loss-tolerant; governance Evidence must remain explicitly selected and
verified.

### Architecture Decision Register

#### D008 - Runtime Trace and Evidence separation

**Decision:** Runtime Trace belongs to MiniCode. Supervisor owns Evidence
generation, verification, ledger admission, and governance interpretation.
An internal RuntimeEvent may be explicitly projected to Contract V1, but all
current projections are non-evidence candidates.

**Reason:** Runtime telemetry is high-volume, best effort, and may be
incomplete. Evidence has a different trust, integrity, retention, and review
lifecycle. Conflating them would either make execution depend on telemetry or
let unverified Runtime claims influence sealing.

**Consequence:** Runtime events contain no Evidence fields. Large execution
payloads are referenced through validated `ArtifactRef` metadata. A future
integration layer may select candidates, but only Supervisor can verify them
and create Evidence Ledger records. Trace sink failure never becomes task or
review failure.

### Phase Status

The Runtime Trace implementation changes only the shadow `AgentRuntime`
facade and new Runtime modules. The Agent Loop kernel, default CLI/TTY, tools,
MCP, Session, Provider behavior, Multi-Agent trace, Planner trace, and
Supervisor repository remain unchanged. Phase completion is gated on the
TypeScript check, 15/15 offline Trace tests, and the complete MiniCode
regression suite without reducing the 439-test baseline. All gates passed:
TypeScript check, lint, 15/15 Trace tests, and 74 suites / 454/454 full tests.

## Phase 9.2.3 - Durable Budget Foundation

Date: 2026-09-21
Scope: Contract V1 BudgetGrant ingestion, run-scoped consumption ledger,
atomic reservation lifecycle, and optional shadow AgentRuntime accounting

### Problem Register

#### P008 - Budget ownership boundary

**Problem**

MiniCode has `maxSteps`, Multi-Agent counters, and a Live Planner budget, but
no single run ledger spans Agent turns, model attempts, tokens, tools, retries,
cost observations, and deadline. Treating Supervisor policy, Trace events, or
an Agent-local counter as actual consumption authority would create competing
truths and allow concurrent or retried work to multiply capacity.

**Context**

Integration Contract V1 freezes Supervisor ownership of `BudgetGrant` policy
and MiniCode ownership of actual execution accounting. Phase 9.2.1 supplies
immutable task/run/session/Agent identity and Phase 9.2.2 supplies best-effort
Runtime Trace. The stable `runAgentTurn()` kernel and default CLI, Provider,
Tool, and MCP behavior must remain unchanged.

**Risk**

Without an atomic pre-dispatch reservation, two concurrent operations can both
observe the last unit. Without stable operation IDs, client retry or restart
can double-charge. Without a root accounting rule, Provider retry, Router
fallback, Agent retry, and Supervisor revision can multiply independent full
budgets. If Trace becomes the ledger, a telemetry failure can either lose
consumption or incorrectly stop execution.

**Decision**

Add a Runtime-owned `BudgetManager` backed by an atomic
`BudgetLedgerStore.transact()` contract. Reuse the immutable Contract V1 grant;
keep mutable `BudgetContext` snapshots outside `AgentContext`. Every known
fact uses atomic `consume()`, and unknown/side-effecting work uses
`reserve()` followed by `commit(actual)` or pre-dispatch `release()`. Stable
operation IDs make exact replay idempotent; semantic collision fails closed.
The optional `AgentRuntime` facade wraps model/tool arguments above the
unchanged kernel. Ledger acknowledgement precedes dispatch, while Runtime
Trace records only post-transaction facts.

**Implementation**

`src/runtime/budget/` contains frozen types, validated ledger snapshots, the
store seam and reference in-memory atomic store, `BudgetManager`, and managed
model/tool adapters. Budget exhaustion is a typed `BLOCKED` control outcome.
The internal Runtime event schema accepts bounded `budget_metadata` only on
`STATE_CHANGED`; it has no Evidence field. Default accounting is explicitly
`LOGICAL_PARTIAL` because current Provider adapters do not expose internal
physical retry attempts. No price calculation was added.

**Verification**

Twenty offline tests cover validation, consumption/remaining, reservation,
commit, release, concurrent no-oversell, exhaustion, deadline, overage,
idempotency and collision, serialization/rehydration, identity, Trace, managed
model/tool boundaries, blocked pre-dispatch, completed-operation replay, and
no-budget parity. TypeScript checking passed and the complete suite increased
from 454/454 to 474/474 with no regression. Details are recorded in
`docs/PHASE9.2.3_BUDGET_IMPLEMENTATION.md`.

**Lesson**

A limit object is policy, not accounting. Safe execution requires one
identity-bound ledger, a write-ahead reservation before dispatch, exact replay
identity, and an explicit distinction between durable control state and
loss-tolerant telemetry.

### Architecture Decision Register

#### D009 - Runtime owns consumption accounting

**Decision:** MiniCode Runtime is the only source of truth for execution-side
consumed and reserved turns, tools, tokens, attempts, revisions, observed cost,
and deadline admission. All mutations pass through the injected atomic ledger
store; Runtime Trace is an optional projection only.

**Reason:** Only the execution Runtime can gate dispatch and observe the model
and tool boundaries. Supervisor policy and post-hoc Trace cannot atomically
prevent concurrent overspend or reconcile a pending side effect.

**Consequence:** A durable deployment must provide a crash-durable
`BudgetLedgerStore` and restore pending reservations before dispatch. The
included in-memory store is an offline atomic reference with export/rehydrate,
not a production persistence claim. Hidden Provider retries remain
`LOGICAL_PARTIAL` until an attempt hook exists.

#### D010 - Supervisor owns budget grant policy

**Decision:** Supervisor alone issues Contract V1 `BudgetGrant` policy and
lineage allocations. MiniCode validates and enforces a supplied grant but does
not enlarge limits, mint a new full budget on retry, derive revision grants, or
calculate Provider prices.

**Reason:** Governance allocation and execution accounting have different
authority. Keeping one owner for each prevents duplicate roots and retry or
revision amplification.

**Consequence:** Provider retry, Router fallback, Agent retry, and tool retry
consume the same Runtime ledger. Supervisor revision requires a lineage-valid
derived grant and cannot reset accumulated root allocation. Supervisor review
retry is not MiniCode execution consumption.

### Phase Status

The Budget implementation changes only new Runtime budget modules, the shadow
`AgentRuntime` facade, its Trace bridge, and the optional internal Runtime
budget metadata. `runAgentTurn()`, default CLI/TTY, Tool implementation, MCP,
Provider adapters, legacy Multi-Agent/Planner paths, and Supervisor repository
remain unchanged. All gates passed: TypeScript check, 20/20 Budget tests, and
75 suites / 474/474 complete tests against the 74-suite / 454/454 baseline.

## Phase 9.2.4 - Scoped Tool Permission Foundation

Date: 2026-09-21
Scope: Identity-bound Tool visibility, immutable role scope, execution-time
enforcement, and Permission/Budget/Trace composition

### Problem Register

#### P009 - Tool permission boundary

**Problem**

The root `ToolRegistry` exposes every registered definition through `list()`
and dispatches any known name through `execute()`. The existing
`PermissionManager` only asks for path, edit, or command approval inside a tool;
it is not Agent-role authorization. Filtering only Provider schemas would still
allow a fabricated call to reach execution, while checking only execution would
still disclose and invite disallowed tools.

**Context**

Phase 9.2.1 established immutable Agent/Run identity, Phase 9.2.2 established
best-effort Runtime facts, and Phase 9.2.3 established a Runtime-owned Budget
ledger. Provider adapters obtain schemas from the registry bound when they are
constructed, and the stable Agent Loop calls `args.tools.execute()`. The Agent
Loop, CLI, Tool implementations, MCP, and Provider code cannot change in this
phase.

**Risk**

A model could see or forge a dangerous tool name, a Supervisor/Reviewer could
receive mutation or shell authority, a late MCP tool could silently widen an
active role, or a denied call could consume Budget before authorization. Using
Agent capabilities or user approval as grants would create additional privilege
escalation paths. Treating denial as a tool body failure would also erase the
control-state distinction.

**Decision**

Add an immutable `PermissionContext`, catalog-bound functional `ToolScope`, and
detached `ScopedToolRegistry` snapshot. One predicate drives `list`, `find`,
`resolve`, and `execute`; explicit deny wins and unknown/late tools fail closed.
The captured Tool definitions also form an independent execution snapshot, so a
same-name root replacement cannot change the dispatched body. The scope is
bound to the exact AgentContext and TraceCollector. Providers in strict mode
must be created through the scoped model-factory seam; AgentRuntime rejects
unpaired model/registry combinations. AgentRuntime places Budget inside the
scope so permission is evaluated before tool-call reservation and dispatch.
Existing resource approvals may only narrow an allowed call.

**Verification**

Twenty-five offline tests cover deterministic serialization, four-role defaults,
role ceilings, visibility/execution equivalence, zero-side-effect denial,
unknown-tool separation, identity-linked denial facts, blocked Runtime closure,
Trace fault isolation, Permission/Budget order, exact successful accounting,
bidirectional model/scope pairing, actual catalog drift, same-name replacement,
snapshot immutability, disposer ownership, legacy parity, and unchanged root
ToolRegistry behavior. TypeScript checking and lint pass; the complete
regression result is recorded in
`docs/PHASE9.2.4_SCOPED_TOOL_PERMISSION_IMPLEMENTATION.md`.

**Lesson**

Authorization is an execution policy, not a prompt hint, capability label, or
post-execution review. Visibility and dispatch must share one frozen predicate,
and that predicate must run before accounting and every side effect.

### Architecture Decision Register

#### D011 - Runtime owns permission enforcement

**Decision:** MiniCode Runtime is the authority that evaluates tool scope and
enforces it immediately before Budget/tool dispatch. A future Supervisor may
issue high-level policy, but it cannot execute a tool or override Runtime
denial. Agent capabilities, plan requests, and legacy user approvals cannot
expand the Runtime role ceiling.

**Reason:** MiniCode alone owns the local Provider schema and the physical
`ToolDefinition.run` boundary. Only an in-process pre-dispatch gate can prevent
a fabricated name, concurrent execution, or a downstream approval from
bypassing Agent-role isolation.

**Consequence:** PermissionContext remains an immutable Runtime sidecar bound to
AgentIdentity rather than mutable state inside AgentContext. Permission denial
is a non-retryable `BLOCKED` control outcome and a bounded Runtime fact, not
Evidence or `TOOL_FAILURE`.

#### D012 - Tool visibility and execution enforcement must both exist

**Decision:** A strict role uses one immutable scoped catalog for Provider
`list()` visibility and Runtime `execute()` authorization. The Provider must be
constructed after MCP hydration with that scoped registry; replacing only the
Agent Loop registry after Provider construction is invalid.

**Reason:** Schema filtering alone is bypassable by a forged call, while an
execution-only gate still exposes disallowed capabilities and encourages bad
calls. Current adapters retain their construction-time registry, so lifecycle
ordering is part of the security contract.

**Consequence:** Scoped registries reject mutation, deny unknown/late additions,
return defensive lists, execute captured definitions, and do not own root
disposers. A scoped model session and execution registry must remain paired in
both directions. The default CLI remains on its unchanged legacy path until a
separately reviewed rollout composes the scope before model construction.

#### D013 - Permission denial is a typed blocking control outcome

**Decision:** In a strict managed scope, authorization rejection throws the
typed, non-retryable `PermissionDenied` control outcome. This supersedes the
Phase 9 Runtime Design Spec section 7.3 recommendation to return a compatible
failed `ToolResult`. The unscoped legacy ToolRegistry continues returning its
existing ToolResult values.

**Reason:** The stable Agent Loop classifies every `ToolResult { ok: false }` as
ordinary tool failure and may continue the model loop. Without changing the
kernel, that representation cannot preserve the required distinction between
`PERMISSION_DENIED` and `TOOL_FAILURE` or close the open Tool/Run as `BLOCKED`.

**Consequence:** A denied strict-scope call produces a structured permission
Runtime fact, terminates that managed run as `BLOCKED`, and does not append a
tool-result message for model recovery. This semantic applies only when callers
explicitly opt into `ScopedToolRegistry`; default CLI and legacy Agent behavior
remain unchanged.

### Phase Status

The implementation changes only new Runtime permission modules, Runtime exports,
the shadow `AgentRuntime` composition, offline tests, and documentation.
`runAgentTurn()`, default CLI/TTY, Tool implementations, legacy
`PermissionManager`, MCP, Provider adapters, and Supervisor repository remain
unchanged. Completion is gated on `npm run check`, 25/25 Permission tests, and
the complete suite without reducing the 474-test baseline. All post-review
gates passed: TypeScript check, lint, 25/25 Permission tests, and 76 suites /
499/499 complete tests against the 75-suite / 474/474 baseline.

## Phase 9.2.5 - Provider Registry and Model Router Foundation

Date: 2026-09-21
Scope: transport-independent Provider abstraction, deterministic model
registry/lifecycle, explicit Router, and optional AgentRuntime composition

### Problem Register

#### P010 - Model Provider boundary

**Problem**

The Agent kernel already consumes `ModelAdapter`, but the CLI composition root
directly chooses and constructs a concrete protocol adapter. Provider
execution, model selection, configuration, tool-schema binding, HTTP retry,
and process lifecycle therefore meet at one boundary with no model registry or
explicit Agent-role route.

**Context**

Phase 9.2.1 established logical Agent model-routing identity, Phase 9.2.2 added
identity-bound Runtime Trace, Phase 9.2.3 added authoritative Budget
accounting, and Phase 9.2.4 added scoped Tool visibility/enforcement. The stable
`runAgentTurn()` kernel, default CLI/TTY, real Provider adapters, Tool/MCP
behavior, Budget, Permission, and Supervisor repository must remain unchanged.

**Risk**

If Provider and Router are one object, an execution adapter can silently choose
another model, bypass role configuration, hide physical attempt identity, or
amplify retries outside the Budget ledger. If Agent identity is reused as the
actual model identity, logical routing intent can be mistaken for a physical
Provider fact. Implicit discovery or "latest" resolution also makes replay and
tests nondeterministic.

**Decision**

Introduce a Runtime-owned `BaseModelProvider`, deterministic
`ProviderRegistry`, physical `ModelIdentity`, capability descriptor, and
explicit-only `ModelRouter`. Provider executes the already selected model;
Router selects; AgentRuntime decides when to invoke. Preserve logical and
physical identities as distinct types and Trace fields. Add an opt-in
`AgentRuntime.runRoutedTurn()` above the unchanged kernel while retaining the
legacy adapter path.

**Implementation**

`src/runtime/provider/` contains validated immutable metadata, typed lookup and
lifecycle errors, exact model/version resolution, explicit Agent-role
bindings, a kernel-compatible routed adapter, and a deterministic offline mock
Provider. Router-managed model events carry bounded actual Provider/model
metadata. Existing `BudgetedModelAdapter` remains the accounting boundary and
the Router never invents usage or price.

**Verification**

Sixteen offline tests cover identity/capability schemas, registration and
lookup failures, exact explicit selection, mock request/stream execution,
lifecycle, Runtime parity, Trace metadata, legacy absence semantics, Budget
accounting, and unknown usage. TypeScript and lint pass; the full suite
increased from 499/499 to 515/515 with no regression. Details are recorded in
`docs/PHASE9.2.5_PROVIDER_REGISTRY_MODEL_ROUTER_FOUNDATION.md`.

**Lesson**

A Provider is an execution capability, not an Agent or a routing policy. Model
selection must be explicit and observable before physical dispatch, while
Provider-specific mechanics remain behind one narrow lifecycle-owned
interface.

### Architecture Decision Register

#### D014 - Provider abstraction before real model integration

**Decision:** Freeze and test the Provider/Registry/Router contracts with one
deterministic offline Provider before adapting any real OpenAI-compatible,
Anthropic-compatible, DeepSeek, Grok, Claude, or other Provider.

**Reason:** Real network behavior, credentials, retry policies, streaming edge
cases, and protocol-specific tool formats would otherwise obscure whether the
ownership boundary itself is correct and could silently change default CLI
behavior.

**Consequence:** Existing real adapters and CLI selection remain untouched.
The foundation proves metadata, lookup, lifecycle, routing, Runtime, Trace, and
Budget composition only; a future real-Provider migration needs its own scope
and regression gate.

#### D015 - Router selects model, Provider executes model

**Decision:** `ModelRouter` alone selects an explicitly configured physical
model; `BaseModelProvider` executes that resolved model. `AgentRuntime` decides
when a request occurs, `BudgetManager` accounts it, and Tool Permission remains
independent.

**Reason:** Combining selection and execution makes actual model identity,
retry ownership, and Budget consumption ambiguous. An explicit selection
boundary supplies deterministic replay and truthful Provider/model Trace
metadata without giving a Provider governance authority.

**Consequence:** There is no implicit default, model discovery, "latest"
selection, fallback, price optimizer, or latency optimizer. Missing or
ambiguous routes fail closed. Future Provider retry and Router fallback must
each consume an attempt from the same root Budget before dispatch.

### Phase Status

The implementation changes only new Runtime Provider modules, the optional
`AgentRuntime` routed facade, bounded internal model Trace metadata, Runtime
exports, offline tests, and documentation. `runAgentTurn()`, default CLI/TTY,
real Provider adapters, Tool/Permission/Budget behavior, MCP, Supervisor, and
legacy direct model behavior remain unchanged. All gates passed: TypeScript,
lint, 16/16 new tests, and 77 suites / 515/515 complete tests against the
76-suite / 499/499 baseline.

## Phase 9.2.6 - Runtime Invocation Contract Blocker Resolution

Date: 2026-09-21
Scope: Runtime invocation identity propagation and explicit model reservation
settlement across AgentRuntime, Router, Provider, Budget, and Trace

### Problem Register

#### P012 - Runtime invocation context gap

**Problem**

Runtime modules individually passed their phase tests but lacked end-to-end
execution identity propagation. `ProviderModelRequest` and the Mock Provider
call log contained model/messages/tools only, while the Budget model adapter
could not reach its release path after a Provider rejection.

**Context**

AgentRuntime already owned the authoritative AgentContext; Trace and Budget
were independently bound to it. The Router selected an exact physical model,
but no task/run/session/Agent correlation crossed its request boundary. Budget
used a write-ahead reservation, then marked dispatch before entering the model
adapter and conservatively committed every thrown outcome.

**Impact**

Provider calls could not be associated with task, run, session, and Agent
identity. The composition gate also could not validate a real
reserve/dispatch-failed/release lifecycle end to end.

**Risk**

Inferring identity from messages or a test closure would create an unverifiable
second identity authority. Releasing every arbitrary Provider error would
instead undercount work when a remote Provider accepted a billable request but
the outcome became unknown.

**Decision**

Introduce a strict immutable RuntimeInvocationIdentity derived only by
AgentRuntime, require Router and Provider requests to forward it, and reject a
routed-adapter mismatch before Trace or Budget admission. Add a typed
RuntimeInvocationDispatchError for the narrower case in which no
accepted/billable result exists. Only that signal authorizes Budget release;
ambiguous errors remain conservatively committed.

**Implementation**

`src/runtime/context/` defines identity serialization/matching and the explicit
invocation state machine. AgentRuntime passes one identity through
ExplicitModelRouter into ProviderModelRequest. MockModelProvider records it for
request and streaming paths. BudgetedModelAdapter now separates Provider
dispatch from commit, releases a definitive typed failure, keeps ambiguous
settlement conservative, and leaves Tool accounting unchanged. RuntimeEvent v2
keeps its existing flat equivalent identity fields instead of adding a second
nested copy.

**Verification**

Twelve offline contract tests cover identity creation/round-trip, Router and
Provider propagation, stream propagation, Trace equivalence, commit/release,
ambiguous settlement, mismatch rejection, reconciliation, and legacy parity.
TypeScript, lint, targeted tests, and the complete regression result are
recorded in `docs/PHASE9.2.6_RUNTIME_INVOCATION_CONTRACT.md`.

**Lesson**

Passing isolated module tests does not prove a composition contract. Identity
must cross the physical request boundary, and reservation rollback must depend
on an explicit outcome classification rather than the mere presence of an
exception.

**Resolution Verification**

The Runtime Foundation Composition Gate Retry V2 now exercises P012 through
one real managed execution path. `AgentRuntime.runRoutedTurn()` derives the
invocation identity, the explicit Router forwards it, the Registry resolves an
exact model, and the Mock Provider records the same task/run/session/Agent
values. The test does not inject identity at the Provider boundary. A negative
case supplies a mismatched routed adapter and is rejected before Runtime Trace,
TURN accounting, model reservation, or Provider dispatch.

The same path verifies model reservation settlement rather than manipulating
the ledger directly: success commits actual usage, a typed definitive dispatch
failure releases, an ambiguous Provider error commits an estimate, and a
Provider success followed by commit-store failure remains reserved for
reconciliation. Replaying that unresolved operation is blocked without a
second Provider dispatch. Permission-denied and Budget-exhausted Tool paths
also prove that no unowned Tool reservation or release is fabricated.

The focused Retry V2 composition suite passes 19/19 offline tests. TypeScript
and lint pass, the seven related Runtime suites pass 117/117 tests, and the
complete regression passes 79 suites / 546/546 tests against the 78-suite /
527-test baseline. P012 is therefore resolved by composition-level evidence,
not merely by isolated contract tests.

### Architecture Decision Register

#### D018 - Runtime invocation identity must propagate across model boundary

**Decision:** AgentRuntime creates one immutable task/run/session/Agent
projection and passes it through RoutedModelRequest into ProviderModelRequest.
Router only validates/forwards it; Provider never generates or repairs it.
AgentRuntime rejects a routed adapter whose recorded identity differs from its
authoritative AgentContext.

**Reason:** Only AgentRuntime owns all four identity dimensions. Without an
explicit value at the Provider request boundary, Provider attempts cannot be
correlated with the same Budget ledger and Runtime Trace without inference.

**Consequence:** ProviderModelRequest is intentionally revised and the offline
Mock records the identity. Trace retains the equivalent flat four fields to
avoid duplicate truth. The identity is run-context correlation; per-call
ordering remains Budget operation ID plus Trace sequence.

#### D019 - Budget reservation requires explicit lifecycle ownership

**Decision:** BudgetedModelAdapter owns each model reservation from acquisition
through terminal settlement. A successful result commits; a typed definitive
dispatch failure releases; an ambiguous error commits the estimate; settlement
failure is surfaced for reconciliation. Router and Provider never mutate the
Budget ledger.

**Reason:** An unreachable release branch cannot prove atomic reservation
lifecycle, while releasing every Provider error creates a budget-evasion path
for requests whose remote outcome is unknown.

**Consequence:** Invocation has explicit transient states
`CREATED -> RESERVED -> DISPATCHING -> COMMITTED` or
`DISPATCH_FAILED -> RELEASED`; the durable ledger remains unchanged at
`RESERVED -> COMMITTED | RELEASED`. Future real Providers need an authenticated
dispatch acknowledgement before claiming the release outcome.

#### D020 - Runtime Foundation Composition Gate Passed

**Decision:** Accept the Phase 9.2 Runtime Foundation Composition Gate after
the offline harness proved Identity, Runtime Invocation Identity, Trace,
Budget, scoped Tool Permission, Provider Registry, explicit Router, and Mock
Provider through one real `AgentRuntime` execution path with Single Agent
semantic parity.

**Reason:** Passing isolated module tests did not prove cross-module identity,
ordering, settlement, or failure semantics. The Retry V2 gate verifies those
boundaries without bypassing Router, scoped execution, Budget accounting, or
Runtime Trace.

**Consequence:** The composition-verified facade and contracts are eligible for
a separate Git baseline freeze decision. This decision alone does not commit
the corpus, migrate default CLI/TTY, implement a real Provider, claim physical
retry visibility, add Supervisor transport, or convert Runtime Trace into
Evidence.

### Phase Status

The blocker-resolution implementation is confined to the new Runtime context
contract, routed Provider request metadata, Mock Provider observability, the
managed model Budget adapter, offline tests, and documentation. It does not
change `runAgentTurn()`, default CLI/TTY, Tool implementations, Permission,
MCP, Supervisor, or any real Provider. Completion is gated on TypeScript,
12/12 invocation tests, and the full suite without reducing the 515-test
baseline.

All gates passed: TypeScript check, lint, 12/12 focused invocation-contract
tests, and 78 suites / 527/527 complete tests against the 77-suite / 515/515
baseline. The two blockers are resolved and the Runtime Foundation Composition
Gate Retry V2 subsequently passed 19/19 focused tests, 117/117 related Runtime
tests, and 79 suites / 546/546 complete tests. Phase 9.2 is ready for the
separate D021 Git baseline freeze with no unresolved P0/P1 blocker.

## Phase 9.2 Runtime Foundation Freeze

Date: 2026-09-21
Scope: inventory, audit, regression verification, and Git baseline freeze for
the complete Phase 9.1/9.2 corpus

### Architecture Decision Register

#### D021 - Phase 9.2 Runtime Foundation Frozen

**Context**

D020 proves that the Runtime Foundation modules compose correctly through one
real offline AgentRuntime path. The implementation, tests, fixtures, and design
records nevertheless remained untracked, so the passing composition state was
not yet a stable Git baseline for real multi-model work.

**Decision**

Freeze the reviewed Phase 9.1 architecture and Integration Contract together
with the complete Phase 9.2 Runtime Foundation into one ordinary Git commit.
D020 remains the composition-gate decision; D021 is the distinct decision that
the verified corpus is complete, audited, and suitable as a repository
baseline.

**Included Scope**

- Contract V1 schemas, semantics, golden fixtures, and offline tests;
- Identity and AgentContext;
- Runtime Trace and legacy dual write;
- Budget grants, ledger, reservations, settlement, and accounting facts;
- scoped Tool visibility and execution enforcement;
- Provider abstraction, Registry, explicit Router, and Mock Provider;
- RuntimeInvocationIdentity and invocation lifecycle semantics;
- the Runtime Foundation composition harness, 19-test gate, and all Phase 9
  architecture, implementation, and freeze documentation.

**Verification**

The pre-freeze corpus passed TypeScript, lint, the 19/19 focused composition
gate, 117/117 related Runtime tests, and the complete 79-suite / 546/546
regression. The freeze workflow additionally requires the same check, lint,
and complete suite from the exact staged corpus and after commit, plus staged
diff, secret, generated-file, repository-status, and Supervisor-state audits.

**Known Deferred Risks**

Unbounded in-memory Trace collection, legacy Multi-Agent/Planner Trace
migration, a production crash-durable Budget store, physical Provider retry
visibility, pricing, unified latency, detailed Runtime termination reason,
dynamic routing, retry/fallback, Artifact storage, and Supervisor transport
remain deferred P2 work. They are not claimed by this freeze.

**Next Phase**

Once the freeze commit and post-commit regression are complete with no
unresolved P0/P1, the sole next phase is
`PHASE9.3_REAL_MULTI_MODEL_RUNTIME`.

## Phase 9.3.0 - Real Provider Integration Audit Closure

Date: 2026-09-22
Scope: bounded recovery, required-source revalidation, formal audit closure,
and compatibility-adapter handoff only. No production Provider implementation.

### Recovery and Verification

- Recovered the prior audit from the durable findings artifact after the formal
  audit document was confirmed absent.
- Revalidated 20 REQUIRED source files and 7 REQUIRED test files.
- No OPTIONAL or EXCLUDED module was used; no real network E2E was claimed.
- Finding counts: P0 = 0, P1 = 5, P2 = 5, P3 = 1.

### D022 - Phase 9.3 Real Provider Integration Uses a Compatibility Layer Over Existing ModelAdapter/Protocol Implementations

**Decision:** Do not rewrite existing HTTP/SSE protocol adapters. Introduce a
compatibility boundary between the frozen `BaseModelProvider` contract and the
legacy `ModelAdapter` / existing real protocol adapters.

**Reason:** The existing adapters already own protocol payload, response,
stream, and tool-schema mechanics, while Phase 9.2 owns Provider identity,
Router selection, Runtime invocation identity, Budget, Permission, and Trace
semantics. Direct wiring would lose those Runtime guarantees.

**Consequence:** Phase 9.3.1 is limited to an offline compatibility adapter,
request/response/usage/error/lifecycle mapping, identity and context metadata
preservation, and composition tests. Default real CLI behavior, real network
E2E, dynamic fallback, pricing, Supervisor, Multi-Agent, and UI remain out of
scope.

### Gate Decision

`PHASE9.3.0_AUDIT_PASS_READY_FOR_COMPATIBILITY_ADAPTER`

### Next Phase

`PHASE9.3.1_COMPATIBILITY_ADAPTER`

## Phase 9.3.1 - Compatibility Adapter Closure

Date: 2026-09-22
Scope: offline compatibility boundary, managed Runtime composition, typed
failure semantics, route-to-context propagation, regression repair, and formal
closure. No real network E2E or default CLI migration.

### Implementation

Introduced `LegacyModelAdapterProvider` as the minimum safe bridge from the
frozen `BaseModelProvider` contract to legacy `ModelAdapter` instances. The
bridge binds physical model identity, exposes descriptor-only scoped tool
visibility, keeps `RuntimeInvocationIdentity` out of prompts, preserves usage,
adapts text deltas to Provider stream events, classifies lifecycle failures,
and supports idempotent disposal. `AgentRuntime.runRoutedTurn()` now forwards
the route-selected physical model id into context preparation.

### D023 - Phase 9.3.1 Offline Compatibility Adapter Accepted

**Decision:** Accept the bounded offline compatibility layer and managed
composition tests as ready for a separate freeze commit.

**Problem encountered:** Initial full regression produced 79 suites / 547 tests
/ 546 pass / 1 fail because the new compatibility test imported
`createModelIdentity`, which is not a public export of `src/runtime/index.ts`.

**Classification and fix:** `TEST_BUG`; changed the test to use the existing
public alias `createProviderModelIdentity`. No production assertion or behavior
was weakened.

**Verification:** Targeted compatibility test 8/8, relevant Phase 9.3.1 tests
55/55, TypeScript check PASS, lint PASS, and full regression 80 suites / 554
tests / 554 pass / 0 fail.

**Boundary:** Physical provider retries remain conservative `LOGICAL_PARTIAL`
accounting and the default real CLI remains unchanged. These are explicit
deferred real-provider concerns, not claims of E2E certification.

### Gate Decision

`PHASE9.3.1_PASS_READY_FOR_REAL_PROVIDER_E2E`

Current Status: `READY_FOR_FREEZE`

Next Exact Action: `PHASE9.3.1_FREEZE_COMMIT`

## Phase 9.3.2.2 - Universal Provider Template Implementation

Starting HEAD: `5c031cca7ab0dd5b886714110ca845938fc19fb1`

### Implementation

Implemented the reusable Provider-layer foundation:

- `ProviderModelRequest` options and metadata extension;
- `ProviderModelResponse` normalization boundary;
- Model Capability Registry;
- Provider Configuration Registry foundation;
- `ModelChunk` stream abstraction;
- typed Provider Error taxonomy.

### Verification

The implementation preserved missing usage as unknown and did not invent cost,
request identifiers, or physical retry counts. Runtime governance remains the
owner of Identity, Trace, Budget, Permission, and lifecycle coordination.
The full regression passed 86 suites / 594 tests / 594 pass / 0 fail, with
check and lint passing.

### D024 - Universal Provider Template as the Common Integration Boundary

**Decision:** Treat the Universal Provider Template as the common Provider
integration boundary. Use configuration-driven OpenAI-compatible adapters where
wire protocols are compatible; use native adapters only when the wire protocol
genuinely differs.

**Reason:** Provider-specific protocol differences must remain below the
Runtime governance boundary so that model additions do not duplicate or weaken
AgentRuntime Identity, Trace, Budget, Permission, or lifecycle semantics.

**Consequence:** This foundation does not validate DeepSeek, GPT, Claude, or
Grok. Real Provider certification remains a separate integration phase.

### Gate

`READY_FOR_SINGLE_PROVIDER_INTEGRATION`

## Phase 9.3.3 - Single Provider DeepSeek Integration

Starting HEAD: `68f1e1fe9ccd9bbb7eca65b17737916317f346e0`

### Implementation and Real E2E

Completed the first real validation of the configuration-driven
Universal/OpenAI-compatible Provider path using DeepSeek. The managed request
traversed the AgentRuntime, ExplicitModelRouter, ProviderRegistry,
OpenAICompatibleProvider, LegacyModelAdapterProvider, and existing OpenAI Chat
Completions adapter.

Verification passed for:

- DeepSeek OpenAI-compatible provider path;
- physical model identity and RuntimeInvocationIdentity;
- Trace completeness;
- Budget settlement (`COMMITTED`, `ACTUAL`);
- actual provider usage (37 input, 18 output, 55 total tokens).

The single request used `deepseek-flash`, `POST /chat/completions`,
`stream=false`, empty tools, no fallback, and no retry. Real tool calling and
real streaming remain untested.

### D025 - Provider Discovery Capability Boundary

**Decision:** Model discovery is an optional Provider capability. Runtime
requires configured model execution, not universal discovery.

**Reason:** A compatible Provider can validate a configured model directly via
its request protocol. `/models` discovery is useful as an optional diagnostic,
but must not be a mandatory Universal Provider contract or Runtime gate.

**Consequence:** Provider integrations may use configuration-driven model
selection while preserving the Runtime governance boundary for Identity,
Trace, Budget, Permission, and lifecycle coordination.

### Gate

`PHASE9.3.3_PASS_READY_FOR_FREEZE`

## Phase 9.3.4.2 - Second Provider OpenAI Official API Real E2E

Date: 2026-09-27

The credential presence check passed without exposing the credential. One
managed request was configured for provider `openai`, model `gpt-4.1-mini`,
`https://api.openai.com/v1/chat/completions`, `stream=false`, empty tools, and
zero provider retries. The request reached the existing AgentRuntime,
ExplicitModelRouter, ProviderRegistry, and OpenAICompatibleProvider path.

The official API connection timed out before an HTTP response. DNS resolved,
but TCP/HTTPS connection establishment to `api.openai.com:443` timed out in the
execution environment; a direct curl control probe reproduced the timeout.
No `/models` discovery, fallback, retry, stream, or tool call was used. The
OpenAI result is therefore `BLOCKED_EXTERNAL_ENVIRONMENT` with blocker
`OPENAI_NETWORK_CONNECT_TIMEOUT`; usage remains `UNKNOWN` and no freeze gate is
claimed. DeepSeek remains `PASS` from Phase 9.3.3.

Detailed evidence is recorded in
`docs/PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_REPORT.md` and the resumable state
is recorded in `docs/PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_STATE.md`.

### Gate

`PHASE9.3.4.2_IMPLEMENTATION_READY_E2E_NETWORK_BLOCKED`

## PHASE9.3.4 Multi-Provider Validation

Date: 2026-09-27 (Asia/Shanghai)

Status: `COMPLETED_AND_FROZEN`

Starting HEAD: `d8e0ca05b9d4b9368d4b143c9e89c985f2d88886`

This is an empirical milestone. D025 remains unchanged; no new long-term
architecture decision or Decision ID is introduced by this validation.

### Validation Evidence

- Phase 9.3.4.0: multi-provider architecture audit `PASS`; ProviderRegistry,
  Configuration, ExplicitModelRouter and Trace passed, Budget passed with the
  `LOGICAL_PARTIAL` boundary, and no P0 was identified.
- Phase 9.3.4.1: two-provider offline composition `PASS`, using
  `deepseek-offline` and `openai-offline`. Explicit routing, identity, Trace,
  shared Budget and failure isolation passed. Provider A succeeded, Provider B
  raised a typed dispatch failure, and Provider A succeeded again.
- Phase 9.3.4.2: two independent real OpenAI-compatible provider services were
  validated through the managed Runtime path.
- Provider A: DeepSeek Official API, model `deepseek-flash`, `PASS`, exact
  response `MINICODE_OK`, Budget `COMMITTED` / `ACTUAL`, actual usage input 37 /
  output 18 / total 55.
- Provider B: Volcengine Ark, model `deepseek-v4-1-flash-260910`, `PASS`, HTTP
  200, exact response `MINICODE_PROVIDER_B_OK`, Budget `RESERVED` -> `COMMITTED`
  / `ACTUAL`, actual usage input 41 / output 27 / total 68.
- Both real providers passed provider resolution, physical model identity,
  RuntimeInvocationIdentity and Trace. Provider B Trace was
  `MODEL_REQUESTED(STARTED)` -> `MODEL_RESPONDED(SUCCEEDED)`.

### Frozen Portability Conclusion

The same generic OpenAI-compatible provider path was successfully
validated against two independent real provider services through
the managed Runtime path.

```text
RUNTIME_CODE_CHANGE_FOR_PROVIDER_B=NO
GENERIC_PROVIDER_CODE_CHANGE_FOR_PROVIDER_B=NO
CONFIG_ONLY_PORTABILITY=YES
```

The evidence covers these two independent real OpenAI-compatible provider
services and their configured models. It does not certify every model,
OpenAI-compatible API, or provider.

Budget accounting remains provider-independent. Physical provider retry
observability remains `LOGICAL_PARTIAL`; exact monetary cost and the pricing /
cost engine remain `DEFERRED`. Token usage does not establish exact physical
retry accounting or billing reconciliation.

### Preserved Troubleshooting Evidence

The OpenAI official attempt remains `BLOCKED_EXTERNAL_ENVIRONMENT`, with
`OPENAI_NETWORK_CONNECT_TIMEOUT`. It is an external network-connectivity
blocker; no Runtime, provider-template or authentication failure was observed.
The first Ark attempt with `deepseek-v4-pro-260425` returned HTTP 404 /
`InvalidEndpointOrModel.NotFound`. The later accessible-selector request passed.
Both failed attempts remain in the detailed report and TASK_STATE history.

### Freeze Verification and Next Baseline

All 216 source/test hashes agree with both preserved post-regression / E2E
baseline manifests. No source or test content changed during freeze. Reused
regression: check `PASS`, lint `PASS`, 88 suites / 614 tests / 614 pass / 0 fail.
The full suite was not rerun. Credential leakage checks passed with
`SECRET_LEAKAGE_MATCHES=0`; no API logs, credentials, TEMP harness, cache,
response dump, dependency change or binary is included in the freeze commit.

Commit: `test(runtime): freeze multi-provider validation`.
The exact Freeze HEAD is written after commit to the existing external
`outputs/phase-9.3-real-provider-runtime/PHASE9.3_HANDOFF.md` and
`outputs/codex-task-state/PHASE9.3.4.1_MULTI_PROVIDER_OFFLINE_COMPOSITION_STATE.md`
and `PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_STATE.md`. The versioned report/state
retain the complete experiment evidence and refer to these final freeze records.

Next is managed real Tool Calling validation: model tool call ->
ScopedToolRegistry execution -> tool result -> model continuation, with allowed
tool visibility and complete Identity / Trace / Budget governance. Additional
providers, native protocol validation, real streaming, exact physical retry
accounting, pricing/cost and SupervisorExecutor remain deferred. This freeze
does not start the next phase or make a real API request.

### Gate

`PHASE9.3.4_FROZEN_READY_FOR_MANAGED_REAL_TOOL_CALLING`

Next Exact Action: `PHASE9.3.5_MANAGED_REAL_TOOL_CALLING_E2E`

## PHASE9.3.5 Scoped Managed Real Tool Calling - Freeze Milestone

Date: 2026-09-29 (Asia/Shanghai)

Status: `COMPLETED_AND_FROZEN`

Starting HEAD: `cf0376ab06cf0e36785a3f7a555c52c07fc0cc9c`

Phase 9.3.5 closed the managed real Tool Calling path after the file resource
scope contract, implementation, offline security matrix and one bounded real
Provider experiment all passed. The freeze scope contains only the seven
production files and one test file implementing and verifying this boundary.

### Security and execution evidence

- Filesystem resource scope: `IMPLEMENTED_AND_OFFLINE_VERIFIED`.
- Capability permission and resource permission remain independent.
- Missing scope and empty grants default deny.
- Canonical path authorization passed for exact files and allowed roots.
- Traversal, absolute escape, file symlink and directory symlink/junction
  escape cases passed.
- Regular-file and argument validation passed with typed failure taxonomy.
- Agent/Invocation resource isolation passed.
- Resource authorization remains at the `ScopedToolRegistry` execution
  boundary and the scope is invocation-bound.
- Offline security matrix T1-T17: `ALL PASS`; targeted suite: 22/22 pass.
- Offline managed model -> `read_file` -> tool result -> continuation loop:
  `PASS`.

### Managed real Tool Calling evidence

- Provider: Volcengine Ark.
- Model: `deepseek-v4-1-flash-260910`.
- Official tool-call capability: `VERIFIED`.
- Exposed tool: one `read_file` with one exact allowed file resource.
- Request #1, model-generated tool call and capability/resource authorization:
  `PASS`.
- Tool execution count: `1`; unauthorized executions: `0`.
- Request #2 tool-result continuation: `PASS`.
- Final response exact match: `YES`.
- RuntimeInvocationIdentity continuity: `PASS` for task_id, run_id, session_id
  and agent_id.
- Trace continuity: `PASS` using the existing MODEL_REQUESTED,
  MODEL_RESPONDED, TOOL_CALLED and TOOL_COMPLETED events plus bounded resource
  authorization metadata.
- Provider attempts: `2`; Budget final state: `COMMITTED`.
- Aggregate provider usage: `ACTUAL_PROVIDER_USAGE`, input `879`, output `128`,
  total `1007`.
- Per-request usage observability: `PARTIAL`; both individual request usages
  remain `UNKNOWN` in the captured evidence. This is P2 observability
  granularity and is not a Phase 9.3.5 blocker.

### Security boundary and regression

- `SECRET_LEAKAGE_MATCHES=0`.
- `PROBE_CONTENT_PERSISTENCE_MATCHES=0`.
- Fixture cleanup: `PASS`.
- Reused latest verified regression: check `PASS`, lint `PASS`, 89 suites,
  636 tests, 636 pass, 0 fail. No full regression was rerun during freeze.
- Residual risk: `TOCTOU_P1_CONTROLLED_ENVIRONMENT_BOUNDARY` for a controlled
  execution environment without adversarial concurrent filesystem mutation.
  This phase does not claim complete filesystem sandboxing, race-free access,
  or OS-level filesystem isolation.

### D026 - Invocation-scoped filesystem resource authorization at the ScopedToolRegistry boundary

**Context**

Managed real Tool Calling requires resource authorization for file-backed tools
in addition to capability authorization. The existing Runtime already owns
invocation identity, permission enforcement, Trace and Budget boundaries.

**Decision**

Filesystem resource authorization belongs at the `ScopedToolRegistry`
execution boundary and is bound to the immutable Runtime invocation identity.
Provider adapters remain filesystem-agnostic. A prepared scope is canonicalized,
held by the scoped registry, and preserved across execution delegates such as
Budget wrappers.

**Consequence**

The managed path can authorize exact existing files and canonical roots before
the tool body while retaining typed capability/resource denial, bounded Trace
metadata and the accepted TOCTOU P1 controlled-environment boundary. This
decision does not claim a complete filesystem sandbox or widen authorization to
arbitrary tools.

### Gate

`PHASE9.3.5_FROZEN`

Next Exact Action: `PHASE9.4.0_RELIABLE_SUPERVISOR_EXECUTOR_CONTRACT_AUDIT`

## PHASE9.4.1 Execution Domain + Structured Handoff Foundation - Freeze Milestone

Date: 2026-09-29 (Asia/Shanghai)

Status: `COMPLETED_AND_FROZEN`

Starting HEAD: `72c087b2c012729f5e3a18f367bdcf3499f37759`

Phase 9.4.1 was reconciled from the earlier sequential design into a cohesive
foundation because `ExecutionDomainRegistry.admit()` is directly founded on
immutable Structured Handoff identity and revision semantics. The historical
Phase 9.4.0 report is preserved; this milestone records the actual boundary
that can be independently admitted, tested and frozen.

The foundation establishes explicit executor identity and ownership through
Execution Domain, immutable task-transfer identity through Structured Handoff,
deterministic duplicate/conflict/stale revision handling, and causal
correlation through the existing Runtime Trace. It does not implement
Checkpoint, Validator, Snapshot, Recovery, Replacement Executor, retry policy,
Supervisor orchestration, a Multi-Agent runtime loop or real model execution.

### D027 - Execution Domains are admitted through immutable, revision-aware structured handoffs

**Context**

An Execution Domain needs an explicit statement of who is executing and what
assignment that subject is authorized to execute. A domain-only identifier
cannot distinguish replay, conflicting delivery or stale assignment revisions.
The Runtime already has identity, permission, resource, budget and Trace
boundaries that can host this admission contract.

**Decision**

Execution Domains are admitted through immutable, canonical,
revision-aware Structured Handoff contracts. The Handoff binds source and
target identities, task intent, constraints, references, expected outputs and
acceptance criteria. Domain admission records the Handoff identity and
revision, returns exact duplicates deterministically, and rejects conflicting
or stale deliveries. Existing Runtime Trace remains the causal event source and
is extended with domain and Handoff correlation fields.

**Consequence**

Execution identity is explicitly scoped by execution domain and task transfer
is explicitly scoped by an immutable Handoff, rather than inferred from shared
conversation state or a process-global active Executor. The foundation does not
decide Checkpoints, validation, snapshots, recovery or replacement ownership;
those remain later workflow contracts.

### Gate

`PHASE9.4.1_FROZEN`

Next Exact Action: `PHASE9.4.2_CHECKPOINT_VALIDATION_CONTRACT`

## PHASE9.4.2.1 Checkpoint + Validation Foundation - Implementation Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `IMPLEMENTATION_COMPLETE_PENDING_FREEZE`

Starting HEAD: `f9378badcd1804a1a1054c10b42ef80afe5313ac`

The Phase 9.4.2 contract is implemented as an offline, deterministic Runtime
foundation. The implementation keeps the existing ExecutionDomain, AgentRuntime,
ScopedToolRegistry and Runtime Trace boundaries and adds the missing
Checkpoint/Validation control point.

### D028 - Checkpoint validation is a separate control decision point

**Context**

An Executor completion claim does not establish that a Checkpoint's assertions
passed. The contract requires immutable EvidenceRefs, an independent Validator
result and a separate Supervisor decision. Protected execution must stop while
that decision is pending.

**Decision**

Add immutable `CheckpointContract`, `EvidenceRef`, `ValidationRequest`,
`ValidationResult` and `CheckpointDecision` values with canonical digests and
typed replay conflicts. Bind them to ExecutionDomain, Handoff identity and
revision. Keep `PASS`, `FAIL` and `INCONCLUSIVE` distinct. Connect active
Checkpoints to one shared Runtime execution guard that blocks model requests,
tool execution, tool bodies and domain completion until an authorized
`APPROVE_CONTINUE` decision follows a current Validator `PASS`.

Use the existing Runtime Trace for Checkpoint, Evidence, Validation and
Decision correlation. Store bounded references and identities rather than
Evidence bodies or private context.

**Consequence**

The offline Runtime can prove that Executor self-report does not release a
Checkpoint, stale artifact or Handoff evidence cannot authorize continuation,
and duplicate immutable operations do not create duplicate control effects.
The implementation remains in-process and does not provide durable Supervisor
orchestration, Snapshot, Recovery, Replacement Executor or real model
execution.

### Implementation evidence

- Checkpoint/Validation foundation tests: 4/4 passed.
- ExecutionDomain integration tests: 4/4 passed.
- Full regression: 91 suites, 644 tests, 644 passed, 0 failed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- `git diff --check`: PASS.
- No real Provider request or network experiment was made.

### Gate

`PHASE9.4.2.1_IMPLEMENTATION_COMPLETE`

Next Exact Action: `PHASE9.4.3_SNAPSHOT_FAILURE_ATTRIBUTION_RECOVERY`

## PHASE9.4.3 Snapshot + Failure Attribution + Recovery - Implementation Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `IMPLEMENTATION_COMPLETE_PENDING_FREEZE`

Starting HEAD: `f9378badcd1804a1a1054c10b42ef80afe5313ac`

Phase 9.4.3 establishes the offline recovery facts needed after Checkpoint
approval: a stable Snapshot reference, a typed FailureRecord, artifact trust
lineage and an explicit RecoveryDecision. The implementation stays within the
existing ExecutionDomain, Handoff and Runtime Trace boundaries.

### D029 - A stable Snapshot is a recoverable reference state, not a workspace copy

`SnapshotContract` records the admitted Handoff identity, context,
workspace, Permission, Budget, Trace position and artifact content identities.
An approved Checkpoint can create a post-approval Snapshot, and a dangerous
side effect can create a pre-side-effect Snapshot. The existing
`workspace-snapshot.ts` remains a workspace-copy backend and does not establish
approval or trust on its own.

### D030 - Recovery preserves failure history and creates a new Executor identity

`FailureRecord` keeps failure class, owner, retry/recovery policy, causal
references and the last stable Snapshot. `RecoveryDecision` records a new
recovery attempt and requires replay identity for current-step retries.
Replacement recovery creates a new Handoff revision and target agent identity;
it can carry only stable Snapshot references and ArtifactRefs proven `VALID` by
the lineage registry. The failed domain and Trace remain part of history.

### D031 - Artifact invalidation follows the consumed branch

Artifact lineage records distinguish `UNVALIDATED`, `VALID`, `INVALID`,
`SUSPECT`, `STALE` and `REQUIRES_REVALIDATION`. Invalidating an upstream
artifact changes only its descendants to `REQUIRES_REVALIDATION`; unrelated
artifacts retain their trust state until independently affected.

### Implementation evidence

- Phase 9.4.3 focused tests: 4/4 passed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Full regression: 92 suites, 648 tests, 648 passed, 0 failed.
- Runtime Trace carries Snapshot, FailureRecord, artifact invalidation and
  RecoveryDecision references through the same collector.
- No real Provider request or network experiment was made.

### Gate

`PHASE9.4.3_IMPLEMENTATION_COMPLETE`

Next Exact Action: `PHASE9.4.4_OFFLINE_SUPERVISOREXECUTOR_SCENARIO_MATRIX`

## PHASE9.4.4 Offline SupervisorExecutor Scenario Matrix - Verification Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `IMPLEMENTATION_COMPLETE_PENDING_FREEZE`

Starting HEAD: `f9378badcd1804a1a1054c10b42ef80afe5313ac`

The deterministic offline matrix now exercises F01–F18 across the existing
ExecutionDomain, Handoff, Checkpoint/Validation, Snapshot, FailureRecord,
ArtifactLineage and Recovery contracts. It keeps Provider, Permission,
Validator, Supervisor and recovery ownership separate and does not invoke a
real model.

### D032 - The offline gate is a scenario contract, not a Supervisor process

The matrix records each failure class, recovery owner and safe next action as
immutable in-process data. It verifies replay/idempotency, Snapshot lineage,
Artifact trust, replacement identity and same-trace correlation before any
real SupervisorExecutor E2E is attempted.

### D033 - Recovery may carry only currently valid artifacts

RecoveryDecision now checks carried `validated_artifact_refs` against the
current ArtifactLineage registry. An artifact that is unvalidated, invalid or
requires revalidation cannot enter a replacement Handoff as accepted input.

### Implementation evidence

- F01–F18: 18/18 passed.
- Snapshot/Recovery replay and conflict checks: 1/1 passed.
- Full regression: 93 suites, 667 tests, 667 passed, 0 failed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- No real Provider request or network experiment was made.

### Gate

`PHASE9.4.4_OFFLINE_SCENARIO_MATRIX_COMPLETE`

Next Exact Action: `PHASE9.4.5_REAL_SUPERVISOREXECUTOR_E2E`

## PHASE9.4.5 Real SupervisorExecutor E2E - Bounded Composition Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `OFFLINE_E2E_PASS_LIVE_NETWORK_BLOCKED_PENDING_FREEZE`

Starting HEAD: `f9378badcd1804a1a1054c10b42ef80afe5313ac`

The new bounded probe composes the existing Runtime Provider path with an
isolated ExecutionDomain, exact file Resource scope, child Budget grant,
independent deterministic Validator, mandatory Checkpoint, ArtifactLineage,
persisted Snapshot references and explicit Recovery evidence.

### D034 - The managed Provider path is now composed with the new Domain flow

The positive offline E2E sends two OpenAI-compatible requests through
`OpenAICompatibleProvider`, preserves the tool-call identity across the
continuation, executes one authorized `read_file`, validates the persisted
Executor observation independently, approves the mandatory Checkpoint and
admits a Snapshot before Domain completion. Runtime model, tool and Budget
events carry the same ExecutionDomain, Handoff and attempt correlation.

### D035 - Validator rejection and Budget exhaustion fail closed in the composed flow

An incorrect answer becomes `FAIL` and `REJECTED` without Snapshot creation.
A one-attempt child Budget stops before a second Provider request and records
`BUDGET_EXHAUSTED` plus an `ABORT_BRANCH` RecoveryDecision. Neither case is
treated as a successful Executor result.

### D036 - The real gate remains open after a transport failure

The configured real probe was limited to two Provider attempts with retries
disabled. It made one request, received no HTTP status and recorded
`NetworkError / NETWORK_ERROR / fetch failed`; no Tool, Validator or Snapshot
claim was made. Local diagnostics found DNS and TCP 443 reachability, while
unauthenticated endpoint probes were reset before an HTTP response. This
supports a transport or endpoint availability diagnosis, not a real E2E pass.

### Implementation evidence

- Phase 9.4.5 focused suite: 3/3 passed.
- Full regression: 94 suites, 670 tests, 670 passed, 0 failed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- `git diff --check`: PASS.
- Real run evidence: `outputs/phase-9.4-reliable-supervisor-executor/run-20260930T080804601Z`.

### Gate

`PHASE9.4.5_OFFLINE_COMPOSED_E2E_PASS_LIVE_NETWORK_BLOCKED`

Next Exact Action: `RETRY_PHASE9.4.5_REAL_SUPERVISOREXECUTOR_E2E_AFTER_ENDPOINT_RECOVERY`

## PHASE9.4.5 Real SupervisorExecutor Success Path - Verification Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `REAL_SUPERVISOR_EXECUTOR_E2E_PASS`

### D037 - The real managed success path passed without changing Runtime semantics

The existing Phase 9.4.5 runner resumed with the already configured
Volcengine Ark Provider and `deepseek-v4-1-flash-260910`. The workflow used
one Structured Handoff, one ExecutionDomain, two successful Provider requests,
one exact-file `read_file`, one EvidenceRef, one independent deterministic
Validator, one mandatory Checkpoint decision and one approved Snapshot.

Validator `PASS` remained behind the active barrier until the Supervisor
issued `APPROVE_CONTINUE`. Trace sequence markers prove the order through final
Domain completion. No fallback, hidden retry, second Executor or new Provider
abstraction was introduced.

The first real run remains preserved as
`EXTERNAL_PROVIDER_NETWORK_FAILURE` at the initial Provider request with
`ABORT_BRANCH` recovery. The successful run is recorded separately at
`outputs/phase-9.4.5-real-supervisor-executor/run-20260930T082626407Z`.

### Implementation evidence

- Real success path: PASS; Provider `200, 200`, one Tool execution,
  Validator `PASS`, Checkpoint `APPROVED`, Snapshot created, Domain
  `COMPLETED`.
- Required success verification flags: PASS; secret/probe scan `0`, fixture
  cleanup `YES`.
- Baseline regression reused: 94 suites, 670 tests, 670 passed, 0 failed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- `git diff --check`: PASS.

### Gate

`PHASE9.4.5_PASS_READY_FOR_FREEZE`

Next Exact Action: `PHASE9.4.5_FREEZE_COMMIT`

## PHASE9.4 Reliable SupervisorExecutor Foundation - Consolidated Freeze

Date: 2026-09-30 (Asia/Shanghai)

Status: `CONSOLIDATED_FREEZE_MILESTONE`

Starting HEAD: `f9378badcd1804a1a1054c10b42ef80afe5313ac`

### Commit history reconciliation

Phase 9.4.2, Phase 9.4.3 and Phase 9.4.4 do not exist as independent Git
commits. The starting HEAD is the Phase 9.4.1 Execution Domain and Structured
Handoff foundation commit. The working tree therefore contains the accumulated
implementation and verification from Phase 9.4.2 through Phase 9.4.5.

The correct freeze shape is
`CONSOLIDATED_PHASE9.4.2_TO_PHASE9.4.5_FREEZE`, with commit message:

`feat(runtime): complete reliable supervisor executor foundation`

This entry is included in that single consolidated freeze. The exact resulting
commit hash is recorded in the external Phase 9.4 report, TASK_STATE and
handoff after the commit is created.

### Durable milestone lineage

- Contract/design completed: Phase 9.4.0 reliable SupervisorExecutor contract
  audit and Phase 9.4.2 Checkpoint/Validation contract.
- Implementation completed: Phase 9.4.2.1 Checkpoint/Validation foundation and
  Phase 9.4.3 Snapshot, Failure Attribution and Recovery implementation.
- Offline verification completed: Phase 9.4.4 SupervisorExecutor scenario
  matrix, including success, Validator rejection, Budget exhaustion and
  recovery/lineage replay checks.
- Real E2E completed: Phase 9.4.5 bounded managed SupervisorExecutor success
  path and separately attributed external Provider failure path.

### Frozen verified capability

The consolidated foundation verifies the following single-process flow:

`Structured Handoff -> ExecutionDomain -> Evidence -> Checkpoint -> Validator`
` -> Barrier -> Supervisor Decision -> Snapshot -> Failure Attribution ->`
`Recovery Decision -> Offline and real SupervisorExecutor completion`

The reliability rules remain explicit: Executor claims require independent
Evidence, Validator `PASS` does not itself release a Checkpoint barrier,
`APPROVE_CONTINUE` belongs to the Supervisor/control authority, stable
Snapshots are created only from approved workflow boundaries, and failures keep
an explicit owner, stage, classification and recovery decision.

The real success evidence uses the configured Volcengine Ark path and
`deepseek-v4-1-flash-260910`. The earlier real Provider transport failure is
preserved as `EXTERNAL_PROVIDER_NETWORK_FAILURE` with no Tool, Validator or
Snapshot execution and `ABORT_BRANCH` recovery. No fallback, hidden retry,
second Executor, streaming path or new Provider abstraction was introduced.

Existing architecture decisions D028 and D029 already cover independent
Checkpoint validation, explicit Supervisor approval and approved-boundary
Snapshot creation. No new Decision ID is added by this consolidated freeze.

### Scope boundary and next gate

This milestone establishes a bounded single-process reliable
SupervisorExecutor foundation. Crash-consistent persistence, process-crash
recovery, distributed recovery, full private conversation-context isolation,
TOCTOU control beyond the controlled test environment, real streaming,
native-provider validation, exact monetary accounting and physical Provider
retry observability remain residual boundaries where they are not already
implemented.

Gate: `PHASE9.4_RELIABLE_SUPERVISOR_EXECUTOR_MAINLINE_FROZEN`

Next Exact Action: `PHASE9.5_RELIABILITY_GAP_AUDIT`

## PHASE9.5.1 Durable State and Execution Attempt Foundation - Freeze Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `PHASE9.5.1_FROZEN`

Starting HEAD: `a3baa70639219b8f02c7d4324a2d0a5c097564e8`

Phase 9.5.1 establishes the local durability foundation required before
implementing durable Snapshot, Budget and Trace recovery. The implementation
adds a versioned `DurableWorkflowStateStore` as the authoritative local
workflow-state abstraction. Runtime Trace remains causal observability and is
not an authoritative recovery database; session JSONL and development output
records remain outside runtime recovery state.

The durable manifest stores workflow, Handoff, ExecutionDomain, attempt,
Checkpoint and reference metadata with a canonical payload digest, monotonic
generation and expected-generation compare-and-swap protection. Same-directory
temporary-file replacement is synced before atomic rename. A short diagnostic
recovery journal records write intent and commit markers without becoming an
event-sourced workflow engine.

ExecutionDomain identity remains the identity of the independently admitted
execution owner. Each concrete `ExecutionAttempt` receives a fresh UUID-backed
identity. Recovery marks an abandoned active attempt `INTERRUPTED`; an
explicit resume mints a new attempt linked with `recovery_from_attempt_id`.
The local lease and fencing epoch deny concurrent writers and fence an older
writer after takeover.

Recovery bootstrap is intentionally metadata-only and fail-closed. It validates
schema, digest, generation, ownership and attempt state. It does not restore a
Snapshot payload or workspace, replay a tool or side effect, reconcile Budget
usage, persist private conversation content, resume a model request, or spawn a
Replacement Executor.

### D038 - Durable local workflow state is authoritative and recovered execution gets a new fenced attempt

Durable local crash recovery must use the versioned workflow-state manifest as
its authoritative state source. Runtime Trace may provide causal evidence and
diagnostics, but it cannot decide which workflow state was durably committed.
Every recovered concrete execution must mint a new `ExecutionAttempt` identity
linked to the interrupted attempt, while generation checks and local fencing
prevent a stale writer from replacing the newer authoritative state.

This decision freezes the single-machine foundation only. It does not claim
full process-crash recovery, side-effect exactly-once behavior, workspace
rollback, durable context persistence, distributed recovery, heartbeat-based
leases or provider retry reconciliation.

### Verification evidence

- D01-D26 durability foundation matrix: 26/26 passed.
- Targeted durability suite: 1 suite, 26 tests, 26 passed, 0 failed.
- Full regression: 95 suites, 696 tests, 696 passed, 0 failed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Sensitive persistence matches: 0.
- No real Provider request and no real kill/restart experiment.

### Gate

`PHASE9.5.1_FROZEN_READY_FOR_DURABLE_RECOVERY_COMPONENTS`

Next Exact Action: `PHASE9.5.2_DURABLE_SNAPSHOT_BUDGET_TRACE_RECOVERY_CONTRACT`

## PHASE9.5.2 Durable Snapshot, Budget and Trace Recovery Components - Freeze Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `PHASE9.5.2_FROZEN_READY_FOR_CONTEXT_RECOVERY_CONTRACT`

Implementation subphase: `PHASE9.5.2.1_DURABLE_SNAPSHOT_BUDGET_TRACE_RECOVERY_IMPLEMENTATION`

Starting HEAD: `c0c6ccbf0ec2aa401e256900abe9b7e4f03f5e19`

Phase 9.5.2.1 adds the local recovery components required by the Phase 9.5.2
contract. `DurableSnapshotStore` persists immutable, versioned and
digest-verified Snapshot records. Stable Snapshot creation remains gated by a
validated Checkpoint and the Supervisor/control authority's `APPROVE_CONTINUE`
decision. Snapshot records are component metadata and references; they do not
copy workspace or conversation bodies.

`BudgetLedgerStore` remains the sole mutable Budget authority. Durable Provider
dispatch records preserve operation identity, reservation state, dispatch
ambiguity, usage settlement, retry counters and A1-to-A2 reconciliation. A
reservation is released only when non-dispatch is proven; unknown external
usage is held or settled conservatively and never treated as zero cost.

Trace recovery uses a new immutable segment for each concrete execution
attempt. A2 links to A1's segment and recovery Snapshot through explicit
metadata and segment-local sequence numbers. Trace remains observability and
causal evidence, not authoritative workflow state.

The implementation commits component records before the authoritative workflow
manifest. The exact manifest generation and its Snapshot, Budget and Trace
references define the committed local recovery set. Records written before that
manifest commit remain orphan candidates and are never selected automatically.

### D039 - The authoritative manifest commits a cross-component recovery set and historical facts remain monotonic

The atomic `DurableWorkflowState` manifest is the commit pointer for a local
recovery set. Snapshot, Budget and Trace component records must be persisted and
verified before the manifest references their exact identities, generations and
digests. A component record written before that manifest commit is not
authoritative and cannot become a recovery target through timestamp or directory
scanning.

Recovering logical working state from a stable Snapshot does not roll back
monotonic historical facts. Committed Budget usage, Trace history,
ExecutionAttempt history, FailureRecords and RecoveryDecisions remain preserved
through A1-to-A2 recovery. This decision does not claim workspace restoration,
side-effect exactly-once behavior, full Context persistence, heartbeat leases,
real process kill/restart recovery, real Provider recovery or distributed
recovery.

### Verification evidence

- RBT01-RBT42: 42/42 passed.
- Targeted suite: 1 suite, 42 tests, 42 passed, 0 failed.
- Full regression: 96 suites, 738 tests, 738 passed, 0 failed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Sensitive persistence matches: 0.
- No real Provider request, real kill/restart experiment or workspace recovery
  was performed.

### Gate

`PHASE9.5.2_FROZEN_READY_FOR_CONTEXT_RECOVERY_CONTRACT`

Next Exact Action: `PHASE9.5.3_CONTEXT_OWNERSHIP_AND_RECOVERY_PROJECTION_CONTRACT`

## PHASE9.5.3 Context Ownership and Recovery Projection - Freeze Milestone

Date: 2026-09-30 (Asia/Shanghai)

Status: `PHASE9.5.3_FROZEN`

Implementation subphase: `PHASE9.5.3.1_CONTEXT_OWNERSHIP_AND_RECOVERY_PROJECTION_IMPLEMENTATION`

Starting HEAD: `2997329640606768d7fce33b8d6182742b190e26`

Phase 9.5.3.1 establishes the minimum Context foundation needed before
Workspace and side-effect recovery. `ContextIdentity` distinguishes ownership,
context kind, workflow/task lineage, execution domain, concrete attempt,
version and digest. Executor-private Context is bound to the concrete
`ExecutionAttempt`; a later attempt receives a new private Context identity and
does not inherit the failed attempt's mutable message state.

`SharedTaskContext` is immutable, versioned and digest-bound. Cross-role sharing
uses immutable, purpose-bound `ContextProjection` records with explicit source
versions, target identity, trust classification, privacy exclusions and exact
Handoff/Snapshot binding. `RecoveryProjection` provides A2 only the validated
and explicitly projected recovery references required by the current recovery
set.

The durable recovery set now includes an exact ContextProjection reference in
addition to Snapshot, Budget and Trace references. The DurableWorkflowState
manifest remains the authoritative commit pointer. Projection records written
before manifest reference are orphan candidates and cannot become recovery
targets through directory or timestamp scanning.

### D040 - Recovered execution crosses attempt boundaries through explicit immutable Context projections

Recovery across execution attempts must use an immutable, version/digest-bound
ContextProjection. A recovered attempt receives a fresh Context identity and
may consume only contractual, validated, approved or explicitly recovery-
derived references. An Executor-unverified private claim cannot become a
recovery fact without the existing Evidence, Validation and approval path.

Raw private conversation, private reasoning, credentials, Authorization
headers, secret tool output and hidden probe content are not default durable
recovery state. Same-agent reuse does not authorize private Context reuse, and
replacement Executor isolation is defined by a new ExecutionDomain, new
ExecutionAttempt and new ContextIdentity.

This decision freezes Context ownership and projection metadata only. It does
not claim full conversation isolation across real processes, full Context body
persistence, real Replacement Executor execution, process-kill recovery,
Workspace recovery, side-effect replay, heartbeat leases, Provider recovery or
distributed recovery.

### Verification evidence

- CTXI01-CTXI42: 42/42 passed.
- Targeted suite: 1 suite, 42 tests, 42 passed, 0 failed.
- CTX01-CTX16 coverage: 12 fully covered, 4 partially covered. Partial cases
  retain the boundaries for artifact invalidation, explicit SharedTaskContext
  refresh, real replacement execution and full runtime Validator prompt-flow
  integration.
- RC01-RC16 coverage: 13 fully covered, 3 partially covered. Partial cases
  retain the boundaries for real process/Workspace resume, explicit shared
  context refresh and real replacement orchestration.
- Full regression: 97 suites, 780 tests, 780 passed, 0 failed.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Sensitive context persistence matches: 0.
- No raw conversation persistence, real Provider request, real process kill,
  Workspace recovery or side-effect replay was performed.

### Gate

`PHASE9.5.3_FROZEN_READY_FOR_WORKSPACE_SIDE_EFFECT_RECOVERY_CONTRACT`

Next Exact Action: `PHASE9.5.4_WORKSPACE_AND_SIDE_EFFECT_RECOVERY_CONTRACT`

## PHASE9.5.4 Workspace and Side-Effect Recovery - Freeze Milestone

Date: 2026-10-02 (Asia/Shanghai)

Status: `PHASE9.5.4_FROZEN`

Implementation subphase: `PHASE9.5.4.1_WORKSPACE_AND_SIDE_EFFECT_RECOVERY_IMPLEMENTATION`

Starting HEAD: `940c6ed366e86b7080ef16548577abd243589d51`

The first Phase 9.5.4.1 freeze audit was `FREEZE_BLOCKED_IMPLEMENTATION_GAPS`.
Blockers B01-B07 identified authoritative workspace fencing, WorkspaceAdmission
revalidation, parent-link containment, exact Snapshot/manifest/Workspace binding,
full new-instance recovery evidence, artifact invalidation, and inconsistent
coverage/security evidence. The implementation repair preserved that failed
attempt and revalidated all seven blockers before this freeze retry.

The frozen workspace foundation gives WorkspaceIdentity a logical identity
independent of the filesystem path. Exact durable WorkspaceState references
bind the stable recovery baseline to the committed Snapshot and manifest
recovery set. The crash-time dirty directory is observed, preserved or
quarantined, and is not implicitly trusted as A2's recovery workspace.

Workspace mutation checks the current authoritative fencing epoch at the actual
mutation boundary. WorkspaceAdmission performs immediate state, canonical-path
and fencing revalidation. Supported exact-content writes persist intent before
mutation and reconcile durable pre-state with the intended post-state before a
retry. An observed third state is ambiguous and blocks automatic recovery.

Unsupported opaque, destructive, arbitrary-shell, broad Git and external
side-effects remain fail-closed or deferred. Artifact trust is revalidated when
recovery-critical source content diverges. A recovered attempt is minted and
admitted only after Snapshot, Budget, Trace, Context, Workspace, SideEffect and
Lease/Fence readiness is safe. The committed recovery set includes an exact
WorkspaceState reference alongside Snapshot, Budget, Trace and ContextProjection
references.

### D041 - Recovered attempts use revalidated workspaces and fail-closed side-effect reconciliation

Unknown or third-state side-effect outcomes are never treated as safe to replay.
Supported mutations must be reconciled against durable intent, authoritative
fencing and observable pre/post state before retry. A recovered attempt is
admitted only to a revalidated recovery workspace and is never implicitly
admitted to the crashed attempt's dirty working directory.

This decision freezes the controlled Git-backed workspace foundation, exact
content-write reconciliation, dirty-workspace quarantine, authoritative
mutation fencing, joint recovery readiness and A2 workspace admission. It does
not claim arbitrary shell recovery, all Git mutation recovery, external API
recovery, orphan child-process recovery, full non-Git rollback, heartbeat,
graceful shutdown, real process kill/restart recovery or real Provider recovery.

### Verification evidence

- B01-B07: repaired and revalidated.
- WSI01-WSI20: 20/20 passed.
- SEI01-SEI26: 26/26 passed.
- JRI01-JRI10: 10/10 passed.
- Targeted repair validation: 4 suites, 68 tests, 68 passed, 0 failed, 0 skipped.
- WS01-WS18 coverage: 10 fully covered, 8 partially covered, 0 deferred.
- SE01-SE24 coverage: 13 fully covered, 5 partially covered, 6 deferred.
- Full regression: 101 suites, 848 tests, 848 passed, 0 failed, 0 skipped.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Sensitive persisted-record matches: 0 across the generated manifest,
  journal, lease, Snapshot, WorkspaceState, ContextProjection, SideEffect,
  quarantine and RecoveryWorkspace metadata categories.
- The full new-instance chain, duplicate-write prevention, historical crash
  evidence preservation and ambiguous-third-state fail-closed behavior were
  verified offline. No real kill/restart, Provider request, external side
  effect, arbitrary shell replay or destructive Git recovery was performed.

### Gate

`PHASE9.5.4_FROZEN_READY_FOR_PROCESS_LIFECYCLE_CONTRACT`

Next Exact Action: `PHASE9.5.5_PROCESS_LIFECYCLE_AND_GRACEFUL_SHUTDOWN_CONTRACT`

## PHASE9.5.5.1 Process Lifecycle and Graceful Shutdown - Freeze Milestone

Date: 2026-10-02 (Asia/Shanghai)

Status: `PHASE9.5.5.1_FROZEN`

Implementation subphase: `PHASE9.5.5.1_PROCESS_LIFECYCLE_AND_GRACEFUL_SHUTDOWN_IMPLEMENTATION`

Starting HEAD: `2204448fc3e7edc33aadb389d119e02ad34e81ce`

Phase 9.5.5.1 establishes the local process lifecycle foundation. A Runtime
process has a restart-safe `ProcessInstanceIdentity`; PID is retained only for
local liveness and diagnostics. Durable process lifecycle facts are separate
from workflow authority, and `RuntimeProcessLock` provides conservative local
ownership with stale-owner takeover only when the available evidence proves it
safe.

Startup persists `STARTING`, acquires process ownership, classifies the
predecessor, passes the startup recovery gate, persists `ACTIVE`, and only then
opens ordinary workload admission. A successor detects an earlier `ACTIVE` or
`QUIESCING` process without a clean marker as an unclean termination fact. The
old process is not required to report its own crash, and process history remains
monotonic.

Provider dispatch and mutating Tool execution require the current process owner
in addition to the existing attempt, workflow fence and budget/resource
guards. Graceful shutdown closes ordinary admission before classifying in-flight
work, persists recovery facts and authoritative state, writes `STOPPED_CLEAN`,
and only then releases workflow ownership and the runtime process lock.
`STOPPED_CLEAN` describes completion of the process shutdown protocol; it does
not imply workflow completion or absence of future recovery work.

Graceful shutdown reduces recovery ambiguity but is not a prerequisite for
crash recovery correctness. The local foundation does not require heartbeat;
heartbeat diagnostics, unified child-process ownership, multi-workflow registry,
service integration, real hard-kill recovery and distributed ownership remain
deferred. Real OS hard-kill recovery is intentionally unverified and belongs to
Phase 9.5.6.

### D042 - Process ownership is restart-safe and successor-recovered

Process ownership is restart-safe and independent of PID. Ordinary workload
admission and mutation require the current process owner in addition to the
existing workflow attempt and fencing checks. Unclean termination is detected
by a successor from durable lifecycle facts, rather than requiring a dead
process to record its own crash. Graceful shutdown is an optimization for
cleanliness, not a prerequisite for crash recovery correctness.

This decision freezes the local ProcessInstanceIdentity, durable lifecycle
store, RuntimeProcessLock, startup recovery gate, RuntimeAdmissionGate,
provider/tool ownership guards, clean-marker ordering and graceful shutdown
foundation. It does not claim heartbeat implementation, unified child-process
ownership, full Windows signal coverage, real hard-kill recovery, real Provider
recovery, arbitrary shell recovery, external API recovery, destructive Git
recovery or distributed ownership.

### Verification evidence

- Process lifecycle targeted validation: 5 suites, 24 tests, 24 passed, 0 failed, 0 skipped.
- PL01-PL16 coverage: 12 fully covered, 4 partially covered, 0 deferred.
- GS01-GS24 coverage: 10 fully covered, 11 partially covered, 3 deferred.
- HK01-HK12 coverage: 0 fully covered, 6 partially covered, 6 deferred; all evidence is simulated or durable-state based.
- Signal coverage: SIGINT full, SIGTERM partial, SIGBREAK deferred, CLI controlled stop full, fatal error partial.
- Full regression: 106 suites, 872 tests, 872 passed, 0 failed, 0 skipped.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Sensitive lifecycle persistence matches: 0 across lifecycle head/history, lock metadata and shutdown metadata.
- No real hard kill, real Provider request, heartbeat implementation or Phase 9.5.6 experiment was performed.

### Gate

`PHASE9.5.5_FROZEN_READY_FOR_REAL_KILL_RESTART_CONTRACT`

Next Exact Action: `PHASE9.5.6_REAL_KILL_RESTART_RECOVERY_E2E_CONTRACT`

## PHASE9.5.6 P0 Workflow Writer-Gate Crash Recovery Repair - Freeze Milestone

Date: 2026-10-02 (Asia/Shanghai)

Status: `PHASE9.5.6_P0_FROZEN`

Implementation subphase: `TARGETED_REPAIR_WORKFLOW_WRITER_GATE_CRASH_RECOVERY`

Starting HEAD: `f2c34e75c6bdb2918a0623ce0a56685600e02d23`

The initial Phase 9.5.6 real-kill contract exposed an
`REAL_E2E_ARCHITECTURE_BLOCKER`: the old workflow writer gate was an
exclusive-create `writer.lock` sentinel without owner metadata. If Process A
applied the exact write after durable intent but crashed before completion and
gate release, Process B could not pass the formal workflow lease takeover
because the stranded gate blocked the lease writer path. The workflow fence
therefore could not advance, and the recovery path formed a circular
dependency.

The targeted repair adds crash-recoverable writer-gate identity and a narrow
startup-only reclamation path. A successor may reclaim a gate only after it
owns the authoritative local `RuntimeProcessLock`, proves the predecessor
identity and stale-owner condition, and keeps ordinary admission closed. The
old gate is archived and a reclamation record is persisted; the successor then
continues through the normal workflow lease/fence takeover. Ordinary mutation
still requires the current workflow fence.

### D043 - Workflow writer gates are crash-recoverable serialization primitives

A workflow writer gate is a crash-recoverable serialization primitive, not an
authority token. During startup recovery, only the current `RuntimeProcessLock`
owner may reclaim a gate proven to belong to a stale process. Workflow
lease/fence takeover follows reclamation and remains the authoritative
mutation boundary. Unknown, corrupt, legacy-unidentified, live or ambiguous
gate ownership fails closed, and stale-gate history is preserved rather than
blindly deleted.

This decision preserves the separation between local Runtime process
ownership, writer serialization and workflow mutation authority. It does not
claim real OS hard-kill recovery, real Provider recovery, arbitrary shell
recovery, child-process recovery, distributed ownership or multi-host gate
recovery.

### Verification evidence

- Original gate: `REAL_E2E_ARCHITECTURE_BLOCKER` caused by the stranded writer
  gate blocking formal workflow lease takeover.
- P0 repair: resolved and offline verified.
- WGR01-WGR30: 30 scenario mappings passed across 8 physical tests.
- Targeted repair validation: 1 suite, 8 tests, 8 passed, 0 failed, 0 skipped.
- Exact-write invocation count: 1.
- Manual/controller gate deletion count: 0.
- Full regression: 107 suites, 880 tests, 880 passed, 0 failed, 0 skipped.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Sensitive persisted writer-gate and recovery metadata matches: 0.
- The exact-write stale-gate recovery chain, new-instance reconstruction,
  fence advancement, historical gate/A1 preservation and
  `RECONCILED_ALREADY_APPLIED` outcome were verified offline. No hard kill,
  victim process, real Provider request or Phase 9.5.6.1 execution was
  performed.

### Gate

`PHASE9.5.6_P0_FROZEN_READY_FOR_REAL_KILL_RESTART_CONTRACT_REVALIDATION`

Next Exact Action: `PHASE9.5.6_REAL_KILL_RESTART_RECOVERY_E2E_CONTRACT_REVALIDATION`

## PHASE9.5.6 Real E2E Workspace Admission and Resume Guard - Freeze Milestone

Date: 2026-10-03 (Asia/Shanghai)

Status: `PHASE9.5.6_RESUME_GUARD_FROZEN`

Implementation subphase: `TARGETED_REPAIR_REAL_E2E_WORKSPACE_ADMISSION_RESUME_GUARD`

Starting HEAD: `bc761a85bb3a9cc65160c2ac21f3fdbd3824fa5d`

The first real hard-kill run, `run-1790963251253-e1ab571f`, was actually
executed and preserved as a failure record. Process A was force-terminated,
Process B was a new OS process, writer-gate reclamation and workflow fencing
worked, and the durable recovery chain reached A2. The run then exposed a
runtime boundary gap: WorkspaceAdmission was recorded but did not constrain
the actual resumed read, and durable workflow completion did not require valid
post-recovery execution evidence. The old result artifact is retained and is
not accepted as a successful recovery proof.

The targeted repair introduces an immutable WorkspaceExecutionBinding and
ResumeExecutionEvidence. A recovered A2 execution is bound to the exact
admitted RecoveryWorkspace, WorkspaceState reference, Process B identity,
current workflow fence and canonical root. The resume boundary revalidates
those facts before reading. Recovery completion consumes evidence produced by
that execution and rejects missing, invalid, stale, wrong-attempt,
wrong-process or wrong-workspace evidence. Normal non-recovery completion
remains compatible.

### D044 - Recovered execution uses an exact admitted workspace binding

A recovered execution is authorized against an exact immutable Workspace
binding, not an arbitrary filesystem path. The binding identifies the
WorkspaceAdmission, WorkspaceState, canonical RecoveryWorkspace root,
recovery attempt, current process and workflow fence. A recovery successor may
transition to `COMPLETED` only from execution evidence produced by the current
recovery attempt against that admitted workspace. Missing or invalid recovery
execution evidence leaves the workflow non-`COMPLETED`, while the Controller
and harness remain evidence-only and cannot mint runtime authority.

This decision preserves the existing Snapshot, Budget, Trace, Context,
Workspace, SideEffect, ProcessLifecycle, RuntimeProcessLock, writer-gate and
workflow-fencing authority boundaries. It does not claim that the previous
real hard-kill run passed, does not upgrade HK05, and does not claim the
repaired runtime has completed a second real hard-kill rerun.

### Verification evidence

- Real Run 1: executed once and failed validation at the WorkspaceAdmission /
  resumed-execution boundary; its evidence remains immutable.
- Gap A `WORKSPACE_ADMISSION_NOT_BOUND_TO_RESUMED_EXECUTION`: resolved and
  offline verified.
- Gap B `WORKFLOW_COMPLETION_NOT_GUARDED_BY_VALID_RECOVERY_RESUME`: resolved
  and offline verified.
- RAR01-RAR28: 28 scenario mappings passed through one physical repair test.
- Targeted validation: 11 suites, 105 tests, 105 passed, 0 failed, 0 skipped.
- Full regression: 108 suites, 885 tests, 885 passed, 0 failed, 0 skipped.
- `npm run check`: PASS.
- `npm run lint`: PASS.
- Sensitive persisted-record matches: 0.
- Real hard-kill rerun: not executed.
- Real Provider calls: 0.
- HK01-HK12 remains 0 FULL / 6 PARTIAL / 6 DEFERRED; HK05 remains PARTIAL.

### Gate

`PHASE9.5.6_RESUME_GUARD_FROZEN_READY_FOR_REAL_E2E_RERUN_CONTRACT_REVALIDATION`

Next Exact Action: `PHASE9.5.6_REAL_KILL_RESTART_RECOVERY_E2E_RERUN_CONTRACT_REVALIDATION`


## PHASE 9.5.6 Real Hard-Kill Restart Recovery E2E - Evidence Freeze

Date: 2026-10-04 (Asia/Shanghai)

Status: \`PHASE9.5.6_REAL_E2E_FROZEN\`

Code baseline before evidence freeze: \`bc32ea1995ba62d02f68ef456fac010f8807c35b\`

This is an evidence milestone for the frozen Phase 9.5.6 implementation. No runtime semantics, harness behavior, test behavior, or deferred capability was added in this freeze.

### Preserved Run 1 failure

Real Run 1, \`run-1790963251253-e1ab571f\`, was executed once and remains preserved and immutable. It proved the real Windows hard-kill front half and most successor recovery, but exposed the WorkspaceAdmission/resumed-execution and completion-guard gap. The D044 contract audit still rejects it as valid recovery because it has no valid admitted-workspace execution binding or ResumeExecutionEvidence. Its historical result is not reclassified.

### Fresh Run 2

A completely fresh Run 2, \`run-1791046913880-cce95c0c\`, used a new run ID, nonce, state roots, temporary Git workspace, Process A, Process B, A1 and A2. Process A was a direct child of the Controller and was force-terminated once on Windows with:

\`taskkill.exe /PID 8396 /F\`

The pre-kill evidence proves that the real writer gate was active and owned by A, the SideEffect intent was durable, Q had been written, completion was absent, and the crash barrier was reached before the kill. A exited without STOPPED_CLEAN or graceful shutdown. The stale writer gate survived and was formally reclaimed by B.

### D043 real evidence

Process B was a new OS/runtime process. It detected A's unclean termination, took RuntimeProcessLock ownership, proved the stale gate owner, reclaimed the gate with Controller deletion and mutation counts both zero, preserved the old gate history, took over the workflow lease after reclamation, and advanced the workflow fence from 1 to 2.

Snapshot, Budget, Trace, Context, Workspace and SideEffect recovery passed. The SideEffect outcome was \`RECONCILED_ALREADY_APPLIED\`; A invoked the exact target write once, B invoked it zero times, and the total remained exactly one.

### D044 real evidence

A1 became \`INTERRUPTED\`. A2 was created after RecoveryReadiness, received a fresh Context, and obtained a durable WorkspaceAdmission plus immutable WorkspaceExecutionBinding for Process B, fence 2, the exact WorkspaceState reference and the canonical admitted RecoveryWorkspace.

A2's resumed read used the admitted RecoveryWorkspace rather than the crash workspace. Runtime-produced ResumeExecutionEvidence recorded \`RESUME_OK\), was bound to A2, the admission, Process B and fence 2, and was produced at logical sequence 13. The A2 completion transition occurred at logical sequence 14 and was accepted only after that evidence. Process B then shut down with STOPPED_CLEAN.

### Frozen capability claims

The following capabilities are verified for the single-machine Windows isolated Runtime fixture, the supported exact-write SideEffect path and the specific HK05 crash window:

- real Windows hard-kill recovery for HK05;
- unclean Process successor recovery;
- real stale writer-gate reclamation;
- real workflow lease/fence takeover;
- supported exact-write reconciliation without duplicate invocation;
- A1-to-A2 recovery successor lineage;
- admitted RecoveryWorkspace resume;
- evidence-guarded recovery completion.

The result is bounded to one controlled victim process, one supported exact-write effect, no real Provider, no victim child process and local single-machine ownership.

The result does not claim all hard-kill windows, arbitrary shell or external API exactly-once behavior, real Provider crash recovery, child-process orphan recovery, multi-host or distributed recovery, power-loss recovery, kernel-crash recovery or filesystem-corruption recovery.

### Verification

- Run 2 result: \`REAL_HARD_KILL_RECOVERY_PASS\`.
- SC: 42/42 pass.
- FC: none triggered.
- SAFE: 19/19 pass.
- RK: 45/45 pass, none not reached.
- HK coverage: 1 FULL / 5 PARTIAL / 6 DEFERRED.
- HK05: FULL.
- Sensitive matches: 0.
- Targeted verification: 14 suites, 193 tests, 193 pass, 0 fail, 0 skip.
- \`npm run check\`: PASS.
- \`npm run lint\`: PASS.
- Full regression: 108 suites, 885 tests, 885 pass, 0 fail, 0 skip.
- Source remained clean at the frozen code baseline.
- Run 2 evidence and the preserved Run 1 evidence were not modified during the freeze audit.

No new Architecture Decision was required. D043 and D044 already define the authority and admitted-workspace boundaries; this entry records their real HK05 evidence milestone.

### Gate

\`PHASE9.5.6_REAL_E2E_FROZEN_READY_FOR_PHASE9.5_FINAL_AUDIT\`

Next Exact Action: \`PHASE9.5_RELIABILITY_HARDENING_FINAL_AUDIT\`

## Phase 9.6 Reliability Evaluation - BENCHMARK_V1 Protocol Freeze

Date: 2026-10-05 (Asia/Shanghai)

Status: `BENCHMARK_V1_HARNESS_AND_MANIFEST_FROZEN`

### D045 - BENCHMARK_V1 freezes an external, versioned reliability comparison protocol

BENCHMARK_V1 compares the exact historical PRE_HARDENING runtime commit
`a3baa70639219b8f02c7d4324a2d0a5c097564e8` with the exact HARDENED runtime
commit `8ec82887b7963bb1caa38269779622fa562cf9eb` through external
VersionEvaluationAdapters. The benchmark adapter does not backport recovery
semantics, repair manifests, mint attempts, advance fences or emulate missing
historical capabilities. A missing capability is recorded as `UNSUPPORTED`;
an adapter incompatibility remains `HARNESS_INCOMPATIBLE`.

BENCHMARK_V1 freezes the S0-S8 scenario semantics, exact repetitions and
seeds, timeout policy, deterministic P-to-Q workload, result classifications,
11-field evidence-completeness denominator, failure-attribution and recovery-
correctness definitions, safety metrics, monotonic timing and recovery-latency
formulas, storage categories, aggregation rules, p95 suppression for N<10,
descriptive-only statistics, canonicality requirements and the single-machine
Windows/no-Provider/no-child-process boundary. S6 is the only real hard-kill
scenario and requires the exact-PID `/F` safety gate without `/IM` or `/T`.

The BENCHMARK_V1 manifest is immutable after this freeze. Any change to the
scenario meaning, repetitions, seeds, timeouts, metrics, classifications,
canonicality rules, evidence requirements or supported boundary requires a new
benchmark version.

Smoke and development runs are noncanonical and cannot enter official
BENCHMARK_V1 aggregates. This entry freezes the evaluation protocol and
instrumentation only; it records no benchmark comparison result and makes no
claim that the hardened runtime outperforms the historical baseline.

### Verification evidence

- Manifest: `benchmarks/reliability/benchmark-v1.manifest.json`.
- Canonical manifest digest:
  `sha256:14bfadb764b75529d53cc3a5f0bf619ee0a96c1690380fa97f7355b01adccf6b`.
- Scenario count: 9, S0-S8; S6 is the only real hard-kill scenario.
- Repetitions: S0-S5/S7-S8 = 10; S6 = 5.
- PRE_HARDENING S0 smoke: PASS; HARDENED S0 smoke: PASS.
- Smoke purpose: `IMPLEMENTATION_SMOKE`; canonical result count: 0.
- Real Provider calls: 0; victim child processes: 0.
- Benchmark-specific tests: 3 suites, 10 tests, 10 passed, 0 failed, 0 skipped.
- Full regression: 111 suites, 895 tests, 895 passed, 0 failed, 0 skipped.
- `npm run check`: PASS; `npm run lint`: PASS.
- Sensitive matches in generated smoke evidence: 0.
- No canonical benchmark replicate or S6 benchmark run was executed.

### Gate

`READY_FOR_PHASE9.6.2_RELIABILITY_BENCHMARK_EXECUTION`

Next Exact Action: `PHASE9.6.2_RELIABILITY_BENCHMARK_EXECUTION`
