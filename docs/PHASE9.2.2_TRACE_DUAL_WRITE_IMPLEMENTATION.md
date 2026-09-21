# Phase 9.2.2 Trace Dual Write Implementation

Date: 2026-09-20
Repository: `D:\MiniCode\minicode-reproduction\source`
Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d`

## 1. Motivation

MiniCode already had useful execution traces, but they were local to the
Agent Loop harness, Multi-Agent orchestrator, or Live Planner. Their schemas
and identity models are different, so none of them is a safe common Runtime
event stream. Phase 9.2.1 supplied immutable `AgentIdentity`, `RunIdentity`,
and `AgentContext`; this phase uses those values to introduce one internal
Runtime event envelope without changing the stable Agent kernel.

The implementation has four goals:

- correlate Runtime events with task, run, session, and Agent identity;
- retain existing trace formats and consumers during migration;
- make trace collection best-effort observability rather than execution
  authority;
- provide a narrow, explicit future projection into Integration Contract V1
  without claiming that Runtime Trace is Supervisor Evidence.

This phase does not add a Supervisor adapter, Evidence Ledger, Review Loop,
Budget Manager, scoped tools, routing, Provider integration, or durable
artifact storage.

## 2. Existing Trace Analysis

### Legacy Trace Map

| Trace | Location | Producer | Consumer | Purpose |
|---|---|---|---|---|
| Agent Loop / Harness v1 | `src/debug/harness-trace.ts`, `src/agent-loop.ts` | `runAgentTurn()` sends Loop events to an optional `AgentLoopObserver`; harness/evaluation callers add run lifecycle records | `HarnessTraceRecorder`, `readTraceEvents()`, harness analyzers, evaluators, golden/badcase tooling, tests | Debug and evaluate a single Agent Loop while preserving messages, compaction, model, tool, and termination facts |
| Sandbox sub-trace | `src/execution/docker-sandbox-executor.ts`, `src/tools/run-command.ts` | Sandbox execution sends `sandbox_*` events through the same observer path | Harness v1 recorder and its existing analysis/test consumers | Record sandbox lifecycle; this is a Harness substream, not a separate schema or store |
| Multi-Agent trace | `src/multi-agent/types.ts`, `src/multi-agent/state-store.ts`, `src/multi-agent/orchestrator.ts` | Orchestrator calls `StateStore.appendTrace()` | Multi-Agent debug/evaluation and badcase/replay artifacts | Record plan/step/retry/replan/state transitions as per-run JSONL |
| Live Planner trace | `src/multi-agent/live-planner/types.ts`, `src/multi-agent/live-planner/live-planner-agent.ts`, `src/multi-agent/live-planner/budget.ts` | Planner and its budget tracker call the configured trace callback | Planner evaluation arrays and badcase JSONL | Record request/attempt/parse/validation/usage and planner-budget facts |
| Session JSONL and console/history logging | `src/session.ts`, CLI/TTY and evaluation output paths | Session and UI/evaluation components | Session restore and humans | Persistence or presentation, not Runtime Trace; intentionally excluded from dual write |

The formats are not interchangeable:

- Harness v1 has `schema_version: 1`, a harness `run_id`, sequence, event type,
  timestamp, and event-specific fields. It has no shared task/session/Agent
  identity.
- Multi-Agent events have run/plan/step/state data but no common schema
  version, event ID, task identity, Agent identity, or shared sequence model.
- Planner events describe provider/model attempts and validation but do not
  carry the common run/task/Agent envelope.
- A broad Harness event-name union is not proof that Planner or Multi-Agent
  producers write Harness records; their producers and stores remain separate.

The minimal safe injection point is the Phase 9.2.1 `AgentRuntime` facade.
It already owns `AgentContext` and can compose observers above
`runAgentTurn()` without changing the kernel. This phase dual-writes that
managed Agent path. Multi-Agent and Live Planner wiring is deliberately
deferred until their composition roots receive an `AgentContext`; fabricating
identity inside their producers would violate the single identity authority
fixed in Phase 9.2.1. Their legacy formats and code paths remain unchanged.

## 3. RuntimeEvent Design

`src/runtime/trace/runtime-event.ts` defines strict internal schema version
`2`. It is not the wire-level `RuntimeEventEnvelope` from Integration Contract
V1.

| Field | Rule |
|---|---|
| `schema_version` | Literal `2` for the internal Runtime schema |
| `event_id` | Stable `event-<sha256-prefix>` from task, run, and sequence |
| `task_id`, `run_id`, `session_id` | Copied from the collector's immutable `RunIdentity` |
| `parent_run_id` | Copied only for a child run |
| `agent_id`, `agent_role` | Both present for Agent-domain events or both `null` for root Runtime events |
| `event_type` | Closed Phase 9.2.2 enum |
| `timestamp` | Offset-aware ISO timestamp from an injectable clock |
| `sequence` | Positive, strictly increasing within one run-scoped collector |
| `status` | Closed enum: `OBSERVED`, `STARTED`, `SUCCEEDED`, `FAILED`, `BLOCKED`, `CANCELLED`; event/status pairs are schema-validated |
| `model_identity` | Optional logical routing identity; required on current model events; not an actual Provider-attempt claim |
| `tool_name`, `tool_call_id` | Bounded tool correlation metadata; tool name is required on tool events |
| `artifact_refs` | Validated references only; task/run identity must match the event |
| `error_metadata` | Bounded, redacted name/message/code; required on `ERROR_OCCURRED` |

Parsed events, nested model/error values, ArtifactRefs, and the ArtifactRef
array are frozen. Raw prompts, complete messages, tool inputs, tool outputs,
file contents, stacks, and secrets are not RuntimeEvent fields.

Root lifecycle events use `agent_id: null` and `agent_role: null`; they do not
impersonate the default Single Agent. Model, tool, and error events are emitted
through a bound `TraceEmitter` and therefore carry the immutable
`AgentIdentity` from `AgentContext`.

`RuntimeEvent != Integration Event != Evidence`. The first is MiniCode's
internal observability record. The second is a selected, transport-independent
Contract V1 projection. Evidence is a Supervisor-owned governance object
created only after verification and ledger admission.

## 4. Event Types

No event type beyond the required closed set was added.

| Event type | Current producer / boundary |
|---|---|
| `RUN_STARTED` | `AgentRuntime` before kernel invocation |
| `TASK_RECEIVED` | `AgentRuntime` after run start and before kernel invocation |
| `MODEL_REQUESTED` | Agent Loop bridge for `model_request` |
| `MODEL_RESPONDED` | Agent Loop bridge for `model_response`; also closes an open request as `FAILED` if the kernel throws |
| `TOOL_CALLED` | Agent Loop bridge for `tool_call_started` |
| `TOOL_COMPLETED` | Agent Loop bridge for completed or failed tool calls; an open call is closed as `FAILED` if the kernel throws |
| `CHECKPOINT_CREATED` | Schema reserved; no producer is added because checkpoint behavior is outside this phase |
| `STATE_CHANGED` | Schema/API available for future Runtime state owners; no Agent Loop state machine was added |
| `ERROR_OCCURRED` | `AgentRuntime` when its kernel throws; the original error is rethrown |
| `RUN_COMPLETED` | Terminal Runtime event after kernel success or failure; status distinguishes the outcome |

Permission inference, compaction events, raw message snapshots, and sandbox
payloads are not opportunistically reclassified. In particular, the bridge
does not infer a permission denial from a generic failed tool result.

## 5. TraceCollector Design

`TraceCollector` is one mutable Runtime service scoped to one immutable
`RunIdentity`. Multiple Agents in a future managed run may bind distinct
`TraceEmitter` instances to the same collector.

Its lifecycle is:

1. **Create** with `RunIdentity` and optional clock, initial sequence, and
   best-effort sinks.
2. **Bind** an immutable `AgentIdentity` when an Agent actor is required.
3. **Append** a validated event. Envelope construction and in-memory insertion
   happen synchronously before optional sink delivery. Sink writes enter a
   run-ordered asynchronous queue and are not awaited by the Agent path.
4. **Read** a frozen snapshot or **export** deterministic newline-delimited
   JSON.
5. **Flush/close** waits for the sink queue and optional sink lifecycle hooks.
   Sink or validation faults are retained in `health().errors`;
   `health().incomplete` becomes true.

The sequence is allocated synchronously before an append first yields, so
concurrent JavaScript callers cannot receive the same sequence from one
collector. `initial_sequence` supports later resume wiring, but this phase
does not persist or restore it. Stable event IDs make a replay of the same
run/sequence identify the same logical event; unique `run_id` ownership keeps
different executions disjoint.

The optional sink queue is serial, preserving event order, and bounded to
1,024 pending writes by default. A full queue drops only that sink delivery
and marks the trace incomplete; it never blocks model/tool execution. An
explicit `flush()` can wait for a slow sink and belongs outside the Agent
critical path.

The collector is an observability component. It is not an execution state
store, checkpoint store, budget ledger, permission authority, or Evidence
ledger.

## 6. Dual Write Strategy

The managed path is:

```text
AgentRuntime(AgentContext, TraceCollector)
  |-- root lifecycle --------------------> RuntimeEvent v2
  `-- legacyAgentTurnKernel
        `-- runAgentTurn(args)            # unchanged
              `-- CompositeAgentLoopObserver
                    |-- caller observer --> legacy event/format unchanged
                    `-- bridge ----------> RuntimeEvent v2
```

The caller's legacy observer is invoked first and receives the exact original
event object. The Runtime bridge is invoked second and maps only bounded,
unambiguous model/tool facts. Root lifecycle events are new-trace-only so an
existing Harness caller does not receive duplicate synthetic lifecycle facts.

Each observer is isolated independently. A legacy observer failure does not
prevent the Runtime bridge from observing the event. Runtime validation or
sink failure does not prevent the legacy observer, model call, tool call, or
kernel result. Collector health exposes loss instead of converting telemetry
failure into task failure.

The bridge tracks open model and tool operations. If the kernel throws, it
first emits failed operation closure events, then `ERROR_OCCURRED`, then the
root terminal `RUN_COMPLETED/FAILED`, and finally rethrows the exact original
error. A failed trace write cannot replace that error or suppress termination.

The legacy Agent Loop already treats observer failures as best effort. This
implementation preserves that policy and does not use Runtime Trace as a
completion, safety, budget, or permission decision.

## 7. Runtime Integration

Only the Phase 9.2.1 facade was extended:

- `AgentRuntime` creates or accepts a run-matched `TraceCollector`;
- it emits root lifecycle/error events;
- it replaces only the optional observer field in a shallow copy of the turn
  arguments with a composite observer;
- `legacyAgentTurnKernel` still calls the existing `runAgentTurn(args)`;
- successful messages are returned unchanged, and kernel errors are rethrown
  by identity after best-effort error tracing.

`src/agent-loop.ts` was not modified. The default CLI/TTY still invokes its
existing path and was not redirected to `AgentRuntime`. Tool execution, MCP,
Session JSONL, Provider behavior, callbacks, and default command behavior are
unchanged.

This is intentionally a shadow managed path. It proves identity-aware dual
write before a later composition-root migration and avoids silently changing
the default Single Agent runtime.

## 8. Supervisor Compatibility

`toContractRuntimeEvent()` is a pure projection, not a transport adapter. It
fails closed by returning `null` for events that cannot be represented without
inventing Contract V1 semantics.

| RuntimeEvent field/value | Contract V1 field/value | Rule |
|---|---|---|
| internal `schema_version: 2` | `minicode-supervisor-integration/v1` | Explicit schema translation; never pass the internal object directly |
| `event_id` | `event_id` | Exact stable value |
| `task_id`, `run_id` | `task_id`, `run_id` | Exact identity values |
| Runtime producer | `producer: MINICODE` | Added by the pure mapper |
| `sequence` | `sequence` | Exact run-local order |
| `timestamp` | `occurred_at` | Exact ISO timestamp |
| `agent_id`, `agent_role` | `agent` | Included for Agent events; role uses the Phase 9.2.1 closed mapping |
| `RUN_STARTED/STARTED` | `run.started`, `RUNNING` | Safe projection |
| `RUN_COMPLETED/SUCCEEDED` | `run.completed`, `COMPLETED` | Safe projection |
| `TOOL_COMPLETED/SUCCEEDED` | `tool.completed` | Safe projection |
| model/task/error/failed tool/failed run/internal state events | no V1 projection yet | Remain internal until failure/state semantics have an authoritative mapper |
| `artifact_refs` | `artifact_refs` | Reference metadata only; identity already validated |
| all current projections | `evidence_candidate: false` | Runtime does not promote Evidence |

Contract V1 permits only `artifact.produced`, `validation.completed`,
`candidate.completed`, and `revision.completed` to become evidence candidates.
None is fabricated by the Agent Loop bridge. A future integration layer may
select a Runtime event and its ArtifactRefs as inputs, but Supervisor must
verify the artifact and build the Evidence Ledger object. Event existence or
an attached ArtifactRef is not itself governance Evidence.

Large tool/test output and file contents must live outside the event and be
represented by `ArtifactRef`. This phase validates references and their
task/run binding only; it does not implement Artifact Storage, hashing I/O, or
URI/path resolution.

## 9. Test Results

All new tests are deterministic and offline. They use fake in-memory models
and tools plus a temporary Harness directory; no Provider, network, MCP,
Docker, or Supervisor process is used.

| Gate | Result |
|---|---|
| Before full suite | 73 suites, 439/439 passed |
| `npm run check` | Passed |
| `npm run lint -- --no-warn-ignored` | Passed |
| `test/runtime-trace.test.ts` | 15/15 passed |
| After full suite | 74 suites, 454/454 passed |

The 15 new tests cover RuntimeEvent creation and immutability, identity
propagation, strict ordering and deterministic IDs, JSONL round-trip,
bounded/redacted bridge behavior, direct/facade parity, Harness v1 reader and
schema compatibility, event/status validation, non-blocking ordered sink
delivery, asynchronous sink fault isolation, legacy observer fault isolation,
model/tool/run failure closure, original-error preservation, ArtifactRef
validation, and safe Contract V1 projection.

## 10. Risks

| Risk | Mitigation / current boundary |
|---|---|
| Default CLI does not yet produce v2 Runtime events | Deliberate compatibility boundary; a later integration gate must migrate the composition root explicitly |
| Multi-Agent and Planner remain separate legacy streams | Do not fabricate identity below their producers; add their bridges only when their composition roots receive one shared `AgentContext`/collector |
| Collector state is in memory | `initial_sequence` makes the resume boundary explicit; persistence/deduplication is not claimed in this phase |
| Very long runs can grow the in-memory event/error arrays | The collector is run-scoped and no database is in scope; production persistence must add retention/streaming limits before enabling unbounded workloads |
| A slow optional sink accumulates work | A bounded serial queue never blocks Agent execution; overflow marks the trace incomplete, and explicit flush owns any wait |
| A sink performs synchronous blocking I/O | `RuntimeTraceSink.write()` must return promptly and place durable work in its Promise; JavaScript cannot isolate a same-thread busy loop |
| Logical model identity is mistaken for an actual Provider target | `model_identity` is documented as routing intent; Provider attempt tracing belongs to later Registry/Router work |
| A trace record is mistaken for execution truth or Evidence | Collector health is advisory, Contract projection is explicit, and all current projections set `evidence_candidate: false` |
| Full tool output is copied into trace | Bridge copies only names/IDs/status; large content requires an ArtifactRef |

There is no unresolved P0/P1 inside this phase's shadow AgentRuntime boundary.
Durable resume and Multi-Agent/Planner composition are explicit later gates,
not capabilities claimed by this implementation.

## 11. Next Step

Proceed only after TypeScript checking, all 15 Trace tests, and the complete
MiniCode regression suite pass without reducing the 439-test baseline.

All three gates passed: TypeScript checking, 15/15 Trace tests, and 74 suites /
454/454 complete tests.

The next single step is **Phase 9.2.3 Budget**: add one hierarchical Runtime
Budget Manager around physical dispatch boundaries while preserving the same
kernel, CLI, dual-write compatibility, and Trace/Evidence separation.
