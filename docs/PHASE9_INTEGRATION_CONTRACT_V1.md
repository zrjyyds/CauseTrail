# Phase 9 MiniCode-Supervisor Integration Contract V1

> Status: **FROZEN FOR OFFLINE CONFORMANCE**
> Schema version: `minicode-supervisor-integration/v1`
> MiniCode baseline: `b6a24a77ec9e8344952d11e71eb95105d20e728d`
> Supervisor baseline: `286029914b0cb9f821bf55a25eb7ad9db35e4f4c`
> Scope: transport-independent contract only; no MCP/HTTP adapter is implemented.

## 1. Purpose

This contract is the smallest shared boundary between MiniCode execution and
trae-codex-supervisor governance. It freezes wire names, ownership, correlation,
idempotency, status, failure, artifact, budget, review, and revision semantics
before either repository implements a real transport.

The executable source of this contract is:

- `src/integration/supervisor-contract-v1/types.ts`
- `src/integration/supervisor-contract-v1/schema.ts`
- `src/integration/supervisor-contract-v1/semantics.ts`
- `src/integration/supervisor-contract-v1/index.ts`

V1 does not change `runAgentTurn()`, CLI behavior, provider routing, tool
execution, checkpoints, Supervisor source, or either repository's native state
model. It does not implement a Provider, pricing engine, MCP/HTTP transport,
server process, or Docker path.

## 2. Ownership

| Boundary | Owner | V1 rule |
|---|---|---|
| Agent Runtime | MiniCode | Produces physical execution state and candidates |
| Provider / Router | MiniCode | Selects and records each actual attempt |
| Tool Runtime | MiniCode | Executes tools; Supervisor never invokes workspace tools |
| Scoped Permission | MiniCode | Enforces before a tool side effect |
| Checkpoint / Resume | MiniCode | Recovers an unfinished, unsealed run under the same `run_id` |
| Runtime Trace | MiniCode | Retains detailed internal observability |
| Runtime Budget Accounting | MiniCode | Source of truth for actual execution-side consumption |
| Task Contract | Supervisor | Admits and freezes objective, criteria, and digest |
| Evidence Ledger | Supervisor | Verifies selected artifacts and creates governance Evidence |
| Review / Revision Governance | Supervisor | Produces review decisions and bounded revision requests |
| Human Review / Validation / Seal | Supervisor | Owns governance gates and immutable seal |
| Shared Contract | Both | Defines identity, references, review/revision, grants, and semantics |

Supervisor supplies an execution policy or `BudgetGrant`; it cannot report
MiniCode's physical usage as if it had observed it. MiniCode cannot create
formal Evidence, approve a review, or seal a governance run.

The Supervisor process may separately account for its own future reviewer
Provider calls. That review-side usage is not MiniCode execution usage and is
outside this execution-grant schema.

## 3. Versioning

- Every top-level shared object carries the exact
  `schema_version = "minicode-supervisor-integration/v1"`.
- A different major version is rejected as `SCHEMA_FAILURE`.
- V1 readers accept additive unknown object fields, but known required fields,
  enum values, and semantic invariants remain closed.
- Removing or renaming a required field, changing field meaning, loosening an
  identity authority, or adding an enum value that changes control flow needs a
  new negotiated major version.
- Wire names are `snake_case`; timestamps are ISO 8601 with an explicit
  offset; byte counts are non-negative integers.
- SHA-256 values are exactly 64 lowercase hexadecimal characters, without a
  `sha256:` prefix.
- `ReviewRequest.revision_no` and `BudgetGrant.revision_no` are zero-based per
  physical run: initial execution is 0 and each same-run revision increments
  it by exactly one. A sealed child starts its own physical run at 0.
  `RevisionRequest.revision_no` is the next correction ordinal in the source
  review lineage; when it requires a child, that ordinal remains provenance
  while the new run starts at 0. Native Supervisor `review_round` is an adapter
  concern; for a simple same-run loop it is `ReviewRequest.revision_no + 1`,
  but it is not a shared identity.

## 4. Identity

### 4.1 Identity Ownership Table

| Field | Required | Creator / authority | Lifecycle | Propagation |
|---|---|---|---|---|
| `task_id` | Always | Supervisor Contract Admission | Once per admitted task; immutable | Supervisor -> MiniCode -> round trip |
| `run_id` | Always | MiniCode Runtime | Once per physical run; immutable | MiniCode -> Supervisor -> round trip |
| `session_id` | Optional | MiniCode Session | May span multiple runs; correlation only | MiniCode -> Supervisor |
| `agent_id` | Agent-originated records | MiniCode Runtime | Stable for one Agent instance in a run | MiniCode -> Supervisor |
| `agent_role` | Agent-originated records | MiniCode Runtime under admitted policy | Fixed for that `agent_id` | MiniCode -> Supervisor |
| `review_id` | After review acceptance | Supervisor Review | Once per accepted logical review; immutable | Supervisor -> MiniCode -> round trip |
| `parent_run_id` | Child run only | MiniCode when it creates the child; Supervisor validates | Permanent child provenance | MiniCode -> Supervisor -> round trip |

`AgentIdentity` contains only `agent_id` and `agent_role`.
`RunIdentity` carries run/task/session/parent correlation and an optional
accepted `review_id`. A MiniCode Agent role named `SUPERVISOR` is an internal
Agent role and is not the trae-codex-supervisor process.

### 4.2 Invariants

1. MiniCode never regenerates a governed `task_id`.
2. Supervisor records the MiniCode `run_id`; it does not create a synonymous
   second execution-run ID.
3. `review_id` is absent before acceptance and must be echoed unchanged
   afterward.
4. `session_id` never aliases `task_id` or `run_id`.
5. `parent_run_id != run_id`.
6. A child may cite a sealed parent only after Supervisor verifies that parent;
   creating the child never modifies parent bytes.
7. A response must match the request's `request_id`, idempotency key,
   `task_id`, `run_id`, `revision_no`, and `review_stage`.
8. `{task_id, run_id}` identifies one physical run in the shared V1 domain.
   Idempotency never relies on `run_id` being globally unique by itself.

## 5. ArtifactRef

`ArtifactRef` names a MiniCode execution artifact; it is not formal Evidence.

| Field | Rule |
|---|---|
| `artifact_id` | Required, stable within its run |
| `task_id`, `run_id` | Required and must match the containing request/event |
| `kind` | `CODE_DIFF`, `TEST_RESULT`, `SHELL_OUTPUT`, `GENERATED_REPORT`, or `OTHER` |
| `relative_path` | Required normalized bundle-relative forward-slash path |
| `sha256` | Required lowercase SHA-256 hex |
| `size_bytes` | Required non-negative byte count |
| `media_type` | Required media type |
| `created_at` | Required timestamp |
| `producer` | `MINICODE` in V1 |

V1 rejects absolute paths, Windows drive paths, backslashes, empty segments,
`.`, `..`, Windows reserved device names, alternate data stream colons,
control/invalid Windows filename characters, and segments with trailing dots
or spaces. URI and remote artifact authorities are deferred. A trusted adapter
must resolve the path below an allowlisted bundle root, resolve
symlinks/junctions safely, recompute hash and size, and only then ask Supervisor
to create Evidence.

Large Tool Results are never inlined into a `ReviewRequest` or integration
event. MiniCode stores the complete bounded/redacted artifact and sends a small
summary plus `ArtifactRef`. Runtime Trace is observation; an artifact is an
execution output reference; Evidence is a Supervisor-created governance object.

## 6. BudgetGrant

`BudgetGrant` is an immutable Supervisor policy/allocation consumed by the
MiniCode execution runtime. It contains:

- identity: `grant_id`, `root_grant_id`, optional `parent_grant_id`,
  `task_id`, `run_id`;
- allocation lineage: zero-based `allocation_sequence`, `allocated_before`,
  immutable `root_limits`, and, for a derived grant,
  `parent_usage_ack_id`;
- scope: `INITIAL_EXECUTION`, `REVISION_EXECUTION`, or
  `SEALED_CHILD_EXECUTION`;
- `revision_no`, `issued_at`, optional `deadline`;
- fixed ownership: `issued_by=SUPERVISOR`,
  `accounting_owner=MINICODE_RUNTIME`;
- at least one limit: `max_turns`, `max_tool_calls`,
  `max_input_tokens`, `max_output_tokens`, `max_cost`,
  `max_provider_attempts`, `max_agent_attempts`, or `max_revisions`.

`max_cost` is a ceiling in integer micro-units with an explicit currency
(`USD` in V1). The contract does not calculate prices. Actual provider/model
usage is recorded by MiniCode; a later benchmark may apply a versioned price
snapshot.

The initial grant has sequence 0, no parent/acknowledgement, and zero
`allocated_before`. A derived revision/child grant must:

- name the immediately preceding grant and a persisted parent usage
  acknowledgement;
- use the next sequence and preserve the exact `root_grant_id` and
  `root_limits`;
- set each `allocated_before` dimension to the prior value plus the preceding
  grant's full reserved limit;
- keep `allocated_before + limits <= root_limits` for every dimension,
  including `max_cost`;
- never extend an existing root/parent deadline.

This is conservative reservation accounting: unused capacity from a preceding
grant is not silently reclaimed. V1 permits one linear active allocation chain
and rejects sibling sequences. Supporting concurrent sibling grants would
require a future durable non-overlap allocator and a new negotiated contract.
MiniCode never manufactures, resets, or enlarges a grant.

Local parent/child validation alone is insufficient under restart or races.
Supervisor therefore owns a durable `BudgetAllocationLedgerState` reference
model with three narrow indexes: admitted grants, unique
`{task_id, run_id} -> root` bindings, and one `{root -> head, state_revision}`
cursor. Admission rules are:

1. The initial grant atomically inserts a unique run binding and root cursor;
   a second root for that task/run fails closed.
2. An exact repeated `grant_id` and payload is a no-op; a changed payload under
   that ID is a collision.
3. A derived grant must name the persisted current head. Persistence advances
   the head with an atomic compare-and-swap on both `head_grant_id` and
   `state_revision`; only one racing sibling can commit.
4. A new sealed-child run is atomically bound to the inherited root. Any later
   attempt to re-root that child fails.

`admitBudgetGrant()` is the pure offline, fail-closed reducer specifying this
behavior. It accepts untrusted inputs and internally validates both the ledger
state and candidate with their schemas before any admission, then verifies
cross-index grant/lineage/run-binding consistency before even returning a
duplicate. Lineage validation replays run admission in allocation order:
ordinary revisions stay on the current run, while every sealed child must use
a run never seen anywhere earlier in that root. Callers cannot bypass capacity
checks by skipping a separate parse, and partial/corrupt restart state,
including a forged `A -> B -> A` run history, fails closed. Its state is
JSON-round-trip safe for restart rehydration. It does not implement a database
or transport. A real Supervisor store must use a unique
constraint/transaction or equivalent durable atomic primitive; an in-memory
check is not conformant. This ledger allocates policy ceilings only; MiniCode
remains the source of truth for actual execution consumption.

| Retry source | Consumption rule |
|---|---|
| Provider retry | Every physical dispatch increments `provider_attempts` in the same grant |
| Router fallback | A new physical attempt; no reset |
| Agent retry | Increments `agent_attempts`; no reset |
| Client/network retry | Reuses the same review operation and allocates no execution budget |
| Supervisor review retry | Supervisor-internal accounting; never charged as MiniCode execution |
| Supervisor revision | Requires an explicit derived revision grant |
| Sealed child | Requires a new run and explicit child grant under lineage policy |

Budget exhaustion produces `BUDGET_EXHAUSTED` and blocks further dispatch. It
does not fabricate task failure or automatically expand a grant.

## 7. Review Contract

The shared boundary is the transport-independent interface:

```ts
type ReviewPort = {
  review(request: ReviewRequest): Promise<ReviewDecision>
}
```

This is a type contract only. It does not imply synchronous HTTP/MCP behavior
and has no implementation in this phase.

### 7.1 ReviewRequest

A request binds one immutable candidate to:

- `request_id` and deterministic `idempotency_key`;
- `task_id`, `run_id`, optional session/parent correlation, and submitting
  `AgentIdentity`;
- mandatory `TaskContractRef { contract_id, digest }`;
- zero-based `revision_no` and `review_stage`;
- the preserved `execution_state`;
- `candidate_digest`, one or more `artifact_refs`, and selected
  `runtime_event_ids`;
- the execution `budget_grant_id` and `requested_at`.

Stages are `EXECUTION_REVIEW`, `REVISION_REVIEW`, and
`FINAL_VALIDATION`. Initial execution review uses revision 0; revision review
uses a revision greater than 0.

### 7.2 ReviewDecision

The decision enum is:

- `APPROVED`: supplied candidate/evidence passed this review gate only;
- `REVISE`: correctable and accompanied by exactly one `RevisionRequest`;
- `BLOCKED`: governance cannot safely advance without external resolution;
- `REJECTED`: explicit terminal rejection of this review path;
- `CANCELLED`: review operation reached durable cancellation.

Only `REVISE` may carry `revision_request`, and it must name the same task,
run, stage, parent review, and next revision. `APPROVED` cannot carry a
failure. Current Supervisor `USER_REQUIRED` maps to
`review_state=WAITING_HUMAN`; native `ERROR` maps to
`IntegrationFailure(REVIEW_FAILURE)`, not a successful decision.

### 7.3 Governance gate order

The V1 projection of the current Supervisor path is ordered: execution or
revision review approval, explicit human approval, `FINAL_VALIDATION`, then an
explicit USER seal request. Native final-validation `PASS` maps to this gate's
`APPROVED`; native `REVISE` creates a child correction path. `SEALED` is set
only after the required manifest/gates succeed; no earlier `APPROVED` result
implicitly skips a later gate or requests a seal.

## 8. Revision Contract

`RevisionRequest` contains `revision_id`, `parent_review_id`,
`task_id`, `source_run_id`, `source_review_stage`, next
`revision_no`, source seal state, continuation mode, reason,
`required_changes`, `required_evidence`, explicit `budget_grant_id`, and
timestamp.

Only validated structured fields are executable inputs. Display text or a
native reviewer's free-form next instruction is not executable authority.

| Source condition | Continuation | Identity rule |
|---|---|---|
| Unsealed `EXECUTION_REVIEW` / `REVISION_REVIEW` returns `REVISE` | `CONTINUE_CURRENT_RUN` | Same `run_id`; append new revision/attempt/evidence version |
| Runtime crash before completion | MiniCode checkpoint resume, not a `RevisionRequest` | Same `run_id` after checkpoint/contract/grant reconciliation |
| `FINAL_VALIDATION` requests revision | `CREATE_CHILD_RUN` | New child `run_id`; do not reopen the terminal path |
| Source run is `SEALED` | `CREATE_CHILD_RUN` | New child `run_id`, `parent_run_id=source_run_id`, verified parent seal digest |
| Objective or acceptance criteria materially change | New Task Contract | Do not disguise it as resume |

A sealed run is immutable. A future child run is allowed and independently
governed; creating it never unseals or edits the parent.

## 9. Status Semantics

Status has three independent axes.

| Axis | Values | Authority |
|---|---|---|
| Execution | `PENDING`, `RUNNING`, `WAITING_TOOL`, `WAITING_HUMAN`, `BLOCKED`, `FAILED`, `COMPLETED`, `CANCELLED` | MiniCode |
| Review | `PENDING`, `REVIEWING`, `REVISE`, `APPROVED`, `BLOCKED`, `WAITING_HUMAN`, `REJECTED`, `CANCELLED` | Supervisor |
| Seal | `UNSEALED`, `SEALED` | Supervisor |

`WAITING_HUMAN` and `REJECTED` are explicit additions to the minimum review
list so that current native `USER_REQUIRED` and the V1 `REJECTED` decision
have lossless projections. Review errors are not a fourth verdict: they are a
`REVIEW_FAILURE` plus a blocked/waiting review state.

Required invariants:

- `COMPLETED != APPROVED`: execution produced a candidate; governance has not
  necessarily accepted it.
- `APPROVED != SEALED`: other validation/human/final gates can remain.
- `SEALED` is immutable history, not proof that execution was successful.
- `SEALED` does not prohibit a future verified child run.
- `COMPLETED -> RUNNING` is legal only for a bounded unsealed revision.
- `SEALED -> UNSEALED` is never legal.

The shared state does not flatten execution validation (`PASS/FAIL`), business
contract outcome, review verdict, or governance closure into one word.

## 10. Failure Semantics

`IntegrationFailure.kind` is one of:

| Kind | Default projection | Meaning |
|---|---|---|
| `RUNTIME_FAILURE` | Execution `FAILED` | Runtime could not complete |
| `PROVIDER_FAILURE` | Execution `BLOCKED` by default | Provider infrastructure/policy prevented progress |
| `TOOL_FAILURE` | Execution `FAILED` | Physical tool operation failed |
| `REVIEW_FAILURE` | Review `BLOCKED` | Reviewer/governance operation failed |
| `TRANSPORT_FAILURE` | No execution mutation | Boundary communication failed or is ambiguous |
| `SCHEMA_FAILURE` | Review/integration `BLOCKED` | Contract payload is invalid/incompatible |
| `BUDGET_EXHAUSTED` | Execution `BLOCKED` | Grant prevents another dispatch |
| `PERMISSION_DENIED` | Execution `BLOCKED` | MiniCode pre-execution permission denied work |
| `CANCELLED` | Relevant operation `CANCELLED` | Durable cancellation, not rollback |

Every failure also carries stable `code`, safe `message`, `origin`,
`retryable`, time, and available task/run/review/request correlation.

No failure kind directly declares business task outcome. In particular:

- transport failure never becomes Agent task failure;
- a lost submission response is ambiguous until reconciled;
- review failure leaves the MiniCode candidate unchanged;
- Provider failure is `FAILED` only when an explicit execution policy makes it
  terminal; the V1 default projection is `BLOCKED`;
- budget exhaustion does not grant permission to reset counters.

## 11. Idempotency

Review submission assumes at-least-once delivery.

1. MiniCode creates and persists one opaque `request_id` for the logical
   submission. Network/client retries reuse it.
2. The semantic key is exactly
   `review-v1/<percent-encoded-task_id>/<percent-encoded-run_id>/<revision_no>/<review_stage>`.
   Both request and decision schemas enforce this canonical value.
3. The canonical request digest is SHA-256 over UTF-8 JSON after recursively
   sorting object keys, retaining array order, omitting undefined properties,
   and emitting no insignificant whitespace.
4. Supervisor must durably store
   `idempotency_key -> request_digest -> review_id/result` before acknowledging
   acceptance.
5. Same key and same digest is a no-op and returns the same logical
   `review_id`.
6. Same key with a different digest is a fail-closed collision.
7. Supervisor restart rehydrates the durable mapping; it never creates a second
   Provider review because an in-memory job map was lost.
8. An ambiguous/lost response is reconciled with the same IDs. A caller does not
   generate a replacement review.

The offline helper simulates persistence by serializing the stored operation
record. Real durable storage is intentionally not implemented in this phase.

## 12. Runtime Event Boundary

`RuntimeEventEnvelope` is an integration projection, not Unified Trace and
not a Supervisor ledger event. It exposes only:

- control identity: schema, `event_id`, producer, task/run, sequence, time;
- optional Agent and execution-state attribution;
- a closed small event taxonomy;
- `evidence_candidate`, `artifact_refs`, a bounded summary, and structured
  failure metadata.

V1 integration event types are run start/complete/fail/block, tool
complete/fail/deny, artifact produced, validation complete, budget
acknowledged/exhausted, candidate complete, and revision complete.

Only these types can set `evidence_candidate=true`:

- `artifact.produced`
- `validation.completed`
- `candidate.completed`
- `revision.completed`

Such an event must carry at least one matching `ArtifactRef`. Candidate status
alone is never Evidence. Supervisor must resolve and validate the artifact
before evidence promotion.

Raw prompts, model deltas, tool arguments/results, spans, internal retry
telemetry, stacks, secrets, and the complete Unified Trace remain internal
observability. Review, human approval, and seal events remain Supervisor
governance events and are never impersonated by MiniCode.

## 13. Golden Fixtures

The canonical corpus is
`test/fixtures/supervisor-contract-v1/`. It contains 17 deterministic JSON
files:

1. `valid_identity`
2. `valid_artifact_ref`
3. `valid_budget_grant`
4. `valid_runtime_event`
5. `valid_review_request`
6. `approved_decision`
7. `revise_decision`
8. `valid_revision_request`
9. `final_validation_revise_decision`
10. `sealed_child_revision_request`
11. `duplicate_review_request`
12. `malformed_schema`
13. `unknown_run`
14. `hash_mismatch`
15. `stale_revision`
16. `transport_failure`
17. `budget_exhausted`

Fixtures contain fixed timestamps and hashes, no secrets, no environment
variables, and no machine-specific absolute paths. Paths use forward slashes.
Negative context cases remain structurally valid where the semantic layer, not
the schema layer, owns rejection.

MiniCode is the V1 canonical fixture location because repositories remain
independent and Supervisor is intentionally unchanged in this phase. A future
Supervisor conformance suite should consume this directory from an explicit
MiniCode checkout/version or vendor an exact digest-pinned copy. Silent manual
copying without a corpus digest/version check is not compatible.

## 14. Contract Tests

The pure offline test is `test/supervisor-contract-v1.test.ts`. It makes no
Provider, network, MCP, server, or Docker calls.

It covers:

- positive schema and fixture-corpus validation;
- required field, enum, and major-version rejection;
- identity creator/authority rules;
- duplicate request, client retry, serialized restart, and collision semantics;
- unknown run and stale revision rejection;
- artifact hash/size/media metadata and portable path validation;
- Execution/Review/Seal state separation and transitions;
- ordinary same-run revision versus final/sealed child continuation;
- failure classification, including transport isolation;
- aggregate retry/fallback/agent consumption under one budget grant;
- durable run/root uniqueness, atomic head advancement, root-ceiling
  allocation lineage, partial-state rejection, sibling rejection, and deadline
  monotonicity;
- evidence-candidate event allowlisting;
- exact request/decision correlation.

Validation record:

| Gate | Result |
|---|---|
| Before change full MiniCode suite | 415/415 passed, 71 suites |
| New Contract V1 test | 14/14 passed, 1 suite |
| TypeScript check | Passed |
| After change full MiniCode suite | 429/429 passed, 72 suites |

## 15. Compatibility Matrix

| Fixture | MiniCode expected | Supervisor expected | Contract semantic |
|---|---|---|---|
| `valid_identity` | Create/validate MiniCode-owned IDs | Record without regenerating; create only `review_id` | One semantic ID has one authority |
| `valid_artifact_ref` | Validate metadata/path and emit reference | Resolve allowlisted path, recompute metadata, then promote | ArtifactRef is not Evidence |
| `valid_budget_grant` | Enforce and account actual execution usage | Issue immutable bounded grant and atomically persist its root/head binding | Policy/grant and accounting are separate; allocation cannot fork/reset |
| `valid_runtime_event` | Emit selected projection only | Treat as candidate input, not ledger event | Integration Event is not Unified Trace/Evidence |
| `valid_review_request` | Persist stable IDs and submit unchanged | Atomically accept once and bind candidate | Candidate is correlated to task/run/contract |
| `approved_decision` | Update Review axis only | Emit correlated approval | APPROVED does not imply COMPLETED or SEALED |
| `revise_decision` | Validate correlation and consume bounded request | Emit one structured revision | Free text is not executable authority |
| `valid_revision_request` | Continue current unsealed run at next revision | Preserve governance lineage | Ordinary REVISE is append-only same-run work |
| `final_validation_revise_decision` | Create a child correction run | Preserve terminal final-validation path | Final validation REVISE never reopens the source run |
| `sealed_child_revision_request` | Create a child with parent provenance | Verify parent and seal digest without mutation | SEALED parent is immutable, not a ban on descendants |
| `duplicate_review_request` | Reuse exact request/key; do not allocate again | Return same logical `review_id`; no second reviewer turn | At-least-once delivery is semantically once |
| `malformed_schema` | Reject before state change | Reject before state change | Major/schema mismatch fails closed |
| `unknown_run` | Do not accept a decision for it | Reject before review creation | No orphan governance review |
| `hash_mismatch` | Stop submission if locally detected | Block evidence promotion | Tampered bytes cannot become Evidence |
| `stale_revision` | Reject old candidate/revision | Reject stale correlation | Revision is monotonic per run |
| `transport_failure` | Preserve candidate/execution state | Preserve ambiguity/block review as policy requires | Transport failure is not task failure |
| `budget_exhausted` | Block further physical dispatch | Do not silently enlarge/reset grant | Retry layers share bounded allocation |

Current Supervisor already has strict input validation, Evidence hash
verification, native review/revision flow, and sealed mutation guards. It does
not yet have this ReviewRequest shape, durable request-key deduplication,
restart rehydration, general BudgetGrant, or enforced sealed-parent validation.
Those are future adapter/Supervisor implementation gates, not reasons to weaken
the frozen contract.

## 16. Evolution Rules

1. Keep both repositories independent for V1; share versioned schema semantics
   and golden fixtures, not source imports or internal object graphs.
2. Preserve Trace, ArtifactRef, Evidence, and formal ledger records as separate
   types linked by stable IDs and validated references.
3. Additive optional metadata may remain V1 only when old readers can ignore it
   without changing control flow or authority.
4. New decision/state/failure enum values, ownership changes, path authority,
   required-field changes, or weaker idempotency need a new negotiated major
   version.
5. Fixture changes require a documented semantic reason and simultaneous
   compatibility-matrix/test updates.
6. No real transport may ship until Supervisor durably maps request key/digest
   to one review, reconciles restart ambiguity, enforces request/result
   identity equality, and persists budget run/root/head changes atomically.
7. No sealed-child workflow may ship until parent existence, seal integrity,
   relation vocabulary, and unchanged parent bytes are verified.
8. Runtime Foundation work may implement MiniCode-owned identity/trace/budget/
   permission foundations behind compatibility defaults, but may not change
   this ownership split or `runAgentTurn()` behavior silently.

All Contract V1 semantic questions identified during the freeze are resolved:
ReviewState preserves `WAITING_HUMAN` and `REJECTED`; revision numbers are
zero-based; hash form is lowercase hex; `TaskContractRef` is mandatory; and
MiniCode's accounting authority is explicitly execution-side.
