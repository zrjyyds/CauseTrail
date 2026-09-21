# Phase 9.2.1 Identity Implementation

Date: 2026-09-20
Baseline HEAD: `b6a24a77ec9e8344952d11e71eb95105d20e728d`
Scope: MiniCode Runtime identity/context only

## 1. Motivation

Phase 8 has a stable Single Agent execution kernel, but its execution records
cannot yet answer which logical task, physical run, conversation session, or
Runtime Agent produced an outcome. Phase 9.2.1 introduces that correlation
before Trace, budget, scoped tools, routing, or Supervisor transport are added.

The implementation preserves two invariants:

1. `runAgentTurn()` remains the stable execution kernel.
2. Identity is created once at a trusted Runtime boundary and is carried as an
   immutable, serializable value instead of being inferred from messages,
   paths, Provider responses, or tool output.

## 2. Current limitation

### 2.1 Before-change code audit

| Question | File / function | Finding |
|---|---|---|
| Agent Loop entry | `src/agent-loop.ts`, `runAgentTurn(args)` | Accepts model, tools, messages, cwd, permissions, callbacks, and observers; no Runtime identity parameter |
| Session management | `src/index.ts`, `src/tty-app.ts`, `src/session.ts` | CLI/TTY creates and propagates `sessionId`; Session persists message JSONL; it has no task/run/agent identity |
| Message/context path | `src/types.ts`, `ChatMessage`; `runAgentTurn()` local `messages` | Conversation state is a `ChatMessage[]`; `ChatMessage.role='assistant'` is a message role, not an Agent role |
| CLI call path | `src/index.ts::main() -> runTtyApp() -> src/tty-app.ts::handleInput() -> runAgentTurn()` (TTY); `src/index.ts::main() -> runAgentTurn()` (non-TTY) | Both default paths call the kernel directly |
| Other kernel callers | `src/evaluation/runner.ts`, `src/evaluation/agent-live.ts`, tests | Evaluation and test code also invokes the same kernel directly |

Before Phase 9.2.1 the effective path was:

```text
CLI / TTY / Evaluation
  -> runAgentTurn(args)
     -> ModelAdapter
     -> ToolRegistry
```

There was no safe field from which `task_id`, `run_id`, or `agent_id` could be
derived. Existing Harness, evaluation, shell task, and multi-agent IDs have
different lifecycles and therefore are not reused.

## 3. Identity Design

`src/runtime/identity.ts` defines the Runtime-owned `AgentIdentity`:

```ts
type AgentIdentity = Readonly<{
  agent_id: string
  agent_role: 'assistant' | 'supervisor' | 'executor' | 'reviewer'
  model_identity: Readonly<{
    routing_profile: string
    preferred_target_id?: string
  }>
  capabilities: readonly AgentCapability[]
}>
```

The current default is `agent_role: 'assistant'`, representing the existing
Single Agent actor. Future roles are type-level extension points only; no
Supervisor, Executor, or Reviewer behavior is activated in this phase.

Construction copies, validates, normalizes, sorts/deduplicates capabilities,
and freezes every nested value. `model_identity` is a stable logical routing
binding. A future Provider retry or Router fallback must record its actual
target as an attempt fact and must not mutate Agent identity.

Capabilities are descriptive Runtime identity data in this phase. They neither
grant tool permission nor replace the future Scoped Tool Registry and current
`PermissionManager`.

## 4. Run Identity Design

`RunIdentity` deliberately keeps three lifecycles separate:

| Field | Meaning | Creator / authority | Lifecycle |
|---|---|---|---|
| `task_id` | One logical user objective | Contract admission or standalone caller | Stable across retry/revision for that objective |
| `run_id` | One physical Runtime execution | MiniCode `RuntimeContextFactory` | New for a from-scratch execution; preserved by an eventual checkpoint resume |
| `session_id` | Conversation/persistence correlation | MiniCode CLI/Session layer | May span multiple runs; resume preserves it |
| `parent_run_id` | Immutable run lineage | MiniCode when creating a child | Optional; fixed for the child and never equal to its `run_id` |

The Runtime factory never regenerates a supplied `task_id` or `session_id`.
Callers may also supply previously persisted `run_id`/`agent_id`; those values
are validated and propagated unchanged.

### 4.1 ID generation

Missing Runtime-owned IDs use SHA-256 over:

```text
schema domain + explicit namespace + kind + monotonic sequence + identity components
```

The result is a portable `run-<32 hex>` or `agent-<32 hex>` identifier. The
strategy does not inspect cwd, hostname, wall clock, process ID, or random
state. Replaying the same explicit namespace and sequence produces the same
IDs; advancing the factory produces a distinct run and Agent instance.

The composition owner must preserve/advance the namespace and sequence when it
eventually persists Runtime state. A resume instead supplies the already
persisted IDs. Phase 9.2.1 does not change the Session/checkpoint schema and
does not wire this shadow factory into the default CLI.

## 5. Context Design

`src/runtime/agent-context.ts` defines:

```ts
type AgentContext = Readonly<{
  identity: AgentIdentity
  run: RunIdentity
  metadata: Readonly<Record<string, JsonValue>>
}>
```

The entire graph is normalized, copied, and frozen. Metadata is restricted to
finite, acyclic JSON data and has deterministic key ordering. It cannot hold a
mutable service, API key, Provider client, budget ledger, or permission
manager. Serialize/parse helpers recreate the validated immutable graph.

Future `trace_context`, `budget_context`, and `permission_context` will be
explicit typed additions. They are intentionally not simulated through loose
objects in this phase; metadata is only an extension-data lane, not an
enforcement interface.

`RuntimeContextFactory` is the sole Phase 9.2.1 boundary that fills missing
`run_id` and `agent_id`. Validation failure does not consume a sequence.

## 6. Runtime Integration Point

The minimum injection point is the new shadow facade in
`src/runtime/agent-runtime.ts`:

```text
AgentContext
  -> AgentRuntime.runTurn(existing args)
     -> legacyAgentTurnKernel(context, args)
        -> runAgentTurn(args)        # unchanged kernel
```

`ContextualAgentTurnKernel` makes context propagation explicit at the facade
boundary. The default adapter deliberately drops only the context argument
when calling the legacy kernel. Phase 9.2.2 subsequently shallow-copies the
argument object only to install a composite trace observer; all existing field
values/references, the return value, error behavior, callbacks, ModelAdapter,
ToolRegistry, and permissions remain unchanged.

No existing caller was redirected. Default CLI/TTY behavior, Session JSONL,
tool execution, MCP lifecycle, and Agent Loop semantics therefore remain
unchanged. Later foundation phases can consume `AgentRuntime.context` for
Trace/budget/scope without importing those concerns into `runAgentTurn()`.

## 7. Contract Mapping

Runtime identity is richer than Integration Contract V1 and uses a different
default role vocabulary. `src/runtime/supervisor-contract-mapping.ts` provides
an explicit, transport-independent projection:

| Runtime field/value | Contract V1 field/value | Rule |
|---|---|---|
| `run.task_id` | `task_id` | Exact value; never regenerated |
| `run.run_id` | `run_id` | Exact value; Supervisor records MiniCode's ID |
| `run.session_id` | `session_id` | Exact optional/correlation value |
| `identity.agent_id` | `agent.agent_id` | Exact value |
| `assistant` | `SINGLE` | Current default Single Agent projection |
| `supervisor` | `SUPERVISOR` | Explicit closed mapping |
| `executor` | `EXECUTOR` | Explicit closed mapping |
| `reviewer` | `REVIEWER` | Explicit closed mapping |
| `run.parent_run_id` | `parent_run_id` | Included only for a child run |
| `model_identity` | Not in Contract V1 | Runtime-only; not sent through V1 |
| `capabilities` | Not in Contract V1 | Runtime-only; not a wire permission grant |

Unknown Runtime roles fail closed. `review_id` is absent because Supervisor
creates it only after accepting a review; it is not part of the execution
identity created here. The mapper is a pure value projection, not an MCP/HTTP
transport adapter.

## 8. Test Results

All tests are offline and use only a fake in-memory `ModelAdapter` where Agent
Loop parity is required.

| Gate | Result |
|---|---|
| Before full suite | 72 suites, 429/429 passed |
| `npm run check` | Passed |
| `npm run lint -- --no-warn-ignored` | Passed |
| `test/runtime-identity.test.ts` | 10/10 passed |
| After full suite | 73 suites, 439/439 passed |

The new tests cover default identity, deep immutability, deterministic run
uniqueness, caller-owned ID propagation, facade context propagation,
serialization/deserialization, malformed data, Contract V1 mapping, role
mapping/fail-closed behavior, child lineage, and direct-kernel/facade parity.

## 9. Risks

| Risk | Mitigation / current boundary |
|---|---|
| Namespace/sequence is recreated for a new execution | Future composition/persistence must restore the sequence or supply persisted IDs; default CLI is not wired in this phase |
| `assistant` is confused with `ChatMessage.role` | Separate `RuntimeAgentRole` type and explicit Contract mapping |
| Actual fallback model mutates logical identity | `model_identity` stores only routing binding; actual target belongs to future attempt Trace |
| Capabilities are mistaken for permission | Documented as descriptive only; no enforcement behavior was added |
| Metadata becomes an untyped service bag | JSON-only validation, deep copy/freeze, no functions/classes/cycles/non-finite numbers |
| Facade subtly changes kernel behavior | Default adapter calls the unchanged function; offline parity test compares complete messages |

There is no unresolved P0/P1 in the Phase 9.2.1 implementation boundary.
Persisting factory sequence/IDs is a later integration requirement, not a
claim made by this shadow-only phase.

## 10. Next Step

Proceed only after `npm run check`, the 10 Identity tests, and the complete
MiniCode regression suite pass without reducing the 429-test baseline.

The next single step is **Phase 9.2.2 Runtime Trace**, using this immutable
`AgentContext` as correlation input while keeping Runtime Trace separate from
Supervisor Evidence and preserving the same stable kernel boundary.
