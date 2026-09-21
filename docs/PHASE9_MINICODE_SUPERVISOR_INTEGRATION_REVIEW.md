# Phase 9 MiniCode–Supervisor Integration Boundary Review

Review ID: PHASE9_MINICODE_SUPERVISOR_INTEGRATION_BOUNDARY_REVIEW_V1
Review date: 2026-09-20 (Asia/Shanghai)
Review mode: read-only source/configuration/test/document audit; documentation is the only write
MiniCode baseline: b6a24a77ec9e8344952d11e71eb95105d20e728d
Supervisor baseline: 286029914b0cb9f821bf55a25eb7ad9db35e4f4c

This document distinguishes facts verified in the current repositories from proposed contracts. No test, Provider request, MCP server, Docker process, dependency installation, Git history mutation, source edit, configuration edit, or repository merge was performed.

Reading convention:

- **CURRENT IMPLEMENTATION** means behavior verified in the audited commits.
- **V1 TARGET CONTRACT** means a design requirement that does not yet exist in code.
- **GAP/RISK** means the difference between those two and must not be read as implemented behavior.

## 1. Executive Summary

### 1.1 Decision

The two projects should remain separate and meet at a small, versioned control-plane contract:

- **MiniCode owns execution**: Agent Loop, model/provider calls, model routing, runtime tools, tool authorization, execution state/checkpoint, runtime trace, and accounting for execution-side tokens/cost/turns/tools/time.
- **trae-codex-supervisor owns governance**: acceptance contract, bounded review/revision policy, review evidence validation, formal run ledger, human/final-review gates, hash verification, and sealing.
- **The shared boundary owns correlation, not implementation**: identity propagation, review submission/status/cancellation messages, revision requests, artifact references, policy/budget envelopes, and normalized cross-system outcome semantics.
- **Trace and Evidence remain different products**. Runtime trace is operational telemetry. Evidence is a selected, minimized, versioned, hash-addressed claim support set. Supervisor events.jsonl is a governance ledger, not a replacement for MiniCode trace.

The recommended V1 communication design is **Option D: an independent, versioned Supervisor integration adapter/message contract outside the Agent ToolRegistry**. A dedicated MCP driver may later implement that port, but the current four-tool MCP surface is not sufficient or safe as the system contract:

1. Supervisor's production stdio entry allows only the Supervisor repository root by default, so it rejects the MiniCode workspace.
2. start_review lacks run/session/agent identity and a request idempotency key.
3. Review jobs are process-owned and are not rehydrated after restart.
4. MiniCode's existing MCP helper turns remote MCP tools into model-visible tools; governance operations must instead be called deterministically by the runtime/control plane.

No physical repository merge is recommended. This preserves MiniCode's recorded 415-test baseline and Supervisor's recorded 209-test baseline as independently regressible gates.

### 1.2 Most important findings

| Finding | Consequence |
|---|---|
| Supervisor comprises three separate persistence domains: MCP jobs, operational loop state, and formal ledger | No single transaction or restart story spans review transport, loop, and seal |
| Current MCP start_review is path-based and non-idempotent | A lost response can lead to duplicate real reviews and multiplied budget |
| Default Supervisor allowedRoots contains only the Supervisor repo | Current production MCP cannot review D:\MiniCode\minicode-reproduction\source as-is |
| start_review task_id is not propagated into the reviewer or public durable job projection | Cross-system task/run correlation is currently incomplete |
| ReviewResult review_id and round are shape-checked but not checked against the expected job/round | A result can be structurally valid yet correlated to the wrong operation |
| Formal Evidence Ledger is not automatically connected to MCP evidence or ReviewResult | An explicit trusted evidence extraction/recording adapter is required |
| Seal is a governance immutability gate; terminal FAIL/BLOCKED can also be sealed | SEALED must never be reported as business task success |
| Seal does not call verifyEvidence and seal finalization is multi-step | Evidence integrity and crash-finalization require explicit hardening before production reliance |
| MiniCode permissions execute before tools; Supervisor review occurs after execution | Supervisor review cannot replace MiniCode runtime authorization |

### 1.3 Compatibility invariant

MiniCode's src/agent-loop.ts runAgentTurn() remains the stable execution kernel. The integration is an outer control-plane concern:

~~~text
AgentRuntime
  ├─ SingleAgentMode -> existing runAgentTurn() (unchanged behavior)
  └─ GovernedMode
       ├─ runAgentTurn() / future MultiAgentOrchestrator
       ├─ evidence projection
       └─ SupervisorReviewPort
~~~

The Supervisor must not be imported into runAgentTurn(), and Supervisor tools must not be added to the model-visible ToolRegistry.

### 1.4 Phase 9 design baseline carried forward

The four existing MiniCode Phase 9 documents establish the following design baseline. This review keeps it unless explicitly marked for modification in Section 17.

| Existing decision | Treatment here |
|---|---|
| runAgentTurn() is the stable Single Agent kernel | Kept; governance wraps it |
| AgentRuntime is a compatibility facade with SingleAgentMode and future governed/multi-agent modes | Kept |
| AgentIdentity is immutable role/model/capability/permission/budget-profile identity | Kept |
| AgentContext carries run/task/identity/state/trace/tool/budget context | Modified only for external contract digest/lineage and clearer ownership |
| Run-scoped TraceCollector with per-agent TraceEmitter | Kept for MiniCode Runtime Trace; not reused as Supervisor ledger |
| Hierarchical BudgetManager/BudgetLedgerStore | Kept and extended with cross-system grants/acks |
| Reservation before side effect plus durable acknowledgement | Kept as a core safety invariant |
| ScopedToolRegistry is built before model/provider adapter | Kept; Supervisor controls are explicitly excluded |
| Existing MultiAgentOrchestrator is the future orchestration integration point | Kept as an experimental seed, not connected to governance before Single Agent parity |

## 2. Repository State

### 2.1 State captured before this report was created

| Repository | Path | Branch | HEAD | Git state |
|---|---|---|---|---|
| MiniCode | D:\MiniCode\minicode-reproduction\source | study/phase-8-real-agent-e2e | b6a24a77ec9e8344952d11e71eb95105d20e728d | Branch is ahead of origin by 2; no tracked changes; four untracked Phase 9 Markdown documents |
| Supervisor | D:\trae-codex-supervisor | master | 286029914b0cb9f821bf55a25eb7ad9db35e4f4c | Clean: status output is only ## master |

The four pre-existing untracked MiniCode documents are:

- docs/PHASE9_BASELINE_ARCHITECTURE_AUDIT.md
- docs/PHASE9_MULTI_MODEL_REFACTOR_PLAN.md
- docs/PHASE9_MULTI_MODEL_RUNTIME_DESIGN_REVIEW.md
- docs/PHASE9_RUNTIME_FOUNDATION_DESIGN_SPEC.md

They were read and not modified. This review adds one further untracked Markdown document only.

### 2.2 Runtime and test entry points

| Concern | MiniCode | Supervisor |
|---|---|---|
| Package runtime | npm run dev -> tsx src/index.ts | npm run mcp:stdio -> node src/mcp/stdioServer.mjs |
| CLI | bin/minicode -> src/index.ts | MCP stdio server; formal ledger also has scripts/run-ledger.mjs |
| Interactive runtime | src/tty-app.ts | Not an Agent executor; review bridge is src/bridge/reviewerService.mjs |
| Core loop | src/agent-loop.ts:117-715, runAgentTurn() | src/loop/supervisedLoop.mjs is a library state machine, not an exposed service |
| Test command | node test/run-tests.mjs | node --test tests/bridge tests/mcp tests/loop tests/ledger |
| Static test inventory | 415 test/it declarations in the current test tree | 209 test declarations in 24 test files |
| Historical gate | Existing Phase 9 documents report 415/415 | Baseline recovery report records 209/209 at this HEAD |
| This review | Tests were not run | Tests were not run |

The test counts above are static source inventory and historical baseline evidence, not a claim that this review reran or passed either suite.

### 2.3 MiniCode execution entry evidence

- src/index.ts:97-120 constructs ToolRegistry, hydrates MCP tools, chooses a real, legacy Anthropic, or mock ModelAdapter, then calls runAgentTurn() at src/index.ts:303.
- src/tty-app.ts calls the same runAgentTurn() kernel at src/tty-app.ts:1494.
- src/types.ts:92-94 defines the current ModelAdapter as next(messages, options) -> AgentStep.
- src/agent-loop.ts:189 begins the step loop; model invocation is args.model.next(...) around lines 344-365; tool execution is args.tools.execute(...) around lines 560-571.
- src/tool.ts:43-132 owns ToolRegistry list/find/execute and input-schema validation.
- src/session.ts persists CLI conversation sessions as per-session JSONL. This is a conversation/session facility, not a general runtime checkpoint or governance ledger.

### 2.4 Supervisor entry evidence

- src/mcp/stdioServer.mjs constructs one default ReviewJobManager and serves stdio.
- src/mcp/server.mjs:19-82 registers exactly supervisor_health, start_review, get_review_status, and cancel_review.
- src/mcp/jobManager.mjs owns asynchronous review jobs and calls src/bridge/reviewerService.mjs.
- src/loop/supervisedLoop.mjs owns bounded review/revision transition rules.
- src/loop/loopRuntimeStore.mjs persists operational loop state.
- src/ledger/runLedger.mjs and related ledger files own the formal append-only lifecycle, evidence records, derived views, and seal.
- docs/ARCHITECTURE.md explicitly states that loop and ledger operations are deliberately not exposed by MCP and that the external TRAE workflow coordinates the three persistence domains.

### 2.5 Supervisor test coverage observed

Static source inventory at the audited HEAD:

| Area | Test declarations | Covered behavior observed |
|---|---:|---|
| bridge | 61 | native process/protocol handling, read-only policy, provider gate, ReviewResult parsing, diagnostics and cleanup |
| MCP | 43 | exact tool surface, strict input/forbidden fields, path containment/size limits, async job, retry, cancel and health |
| loop | 63 | transition guards, review/turn limits, required-change association, no-effect/stall, persistence and cross-reference validation |
| ledger | 42 | sequence/payload integrity, idempotent event append, snapshot recovery, evidence version/hash, human/final gates, seal and parent fields |
| Total | 209 | Static declarations only; not executed in this review |

Important uncovered integration behaviors include cross-repository identity, MiniCode workspace admission, review-job restart recovery, request idempotency, expected review-ID/round correlation, strong acceptance criteria, parent-seal enforcement, loop/ledger atomic coordination, and seal-finalization recovery.

## 3. Capability Matrix

Owner values are deliberately limited to MINICODE_RUNTIME, SUPERVISOR, SHARED_CONTRACT, and KEEP_SEPARATE.

| Capability | MiniCode | Supervisor | Overlap | Recommended Owner |
|---|---|---|---|---|
| Agent Loop | Production runAgentTurn() model/tool loop | No executor loop; only review workflow state | Both use “loop” terminology but different semantics | MINICODE_RUNTIME |
| Planner | Experimental planner/live-planner modules | No task planner; accepts task summary/contract | Supervisor reviews plans/evidence but does not plan execution | MINICODE_RUNTIME |
| Executor | Production Agent/tool executor plus experimental scripted executor | TRAE is assumed external executor | Supervisor must not execute revisions | MINICODE_RUNTIME |
| Reviewer | Experimental deterministic reviewer in multi-agent code | Real bounded read-only Codex reviewer and ReviewResult V1 | MiniCode reviewer can remain local step validation; formal governance review is Supervisor | SUPERVISOR |
| Tool Calling | Model tool calls in runAgentTurn() | MCP tools expose review control only | Different planes | MINICODE_RUNTIME |
| Tool Registry | src/tool.ts and src/tools | Four MCP contracts, not an executor registry | Supervisor tools must not enter Agent registry | MINICODE_RUNTIME |
| MCP | Client/bridge that publishes remote tools to model | stdio review transport with four tools | Protocol commonality only; responsibilities differ | KEEP_SEPARATE |
| Session | Conversation JSONL, resume/fork | No MiniCode-style session | job/loop/run IDs are not sessions | MINICODE_RUNTIME |
| Memory | Runtime memory/prompt support | No Agent memory | Review evidence is not memory | MINICODE_RUNTIME |
| Skill | Discovery/load tool and prompt injection | External TRAE Skill coordinates workflow | Separate trust and lifecycle domains | KEEP_SEPARATE |
| Sandbox | Command/runtime permissions and optional Docker executor | Reviewer bridge fixes read-only sandbox/approval | Each process must enforce its own sandbox | KEEP_SEPARATE |
| Checkpoint | Experimental multi-agent state store/resume | Operational loop state snapshots | Same word would hide different owners | MINICODE_RUNTIME |
| Resume | Session and experimental unfinished-run resume | Loop reload; MCP job does not resume | Sealed continuation is not resume | MINICODE_RUNTIME |
| Trace | Harness, planner, multi-agent traces | Job diagnostics, loop journal, formal events | Formats and semantics differ | KEEP_SEPARATE |
| Evaluation | Harness, live agent, sandbox, multi-agent evaluation | Review/governance unit tests | Benchmark joins outputs without merging engines | KEEP_SEPARATE |
| Badcase Replay | Harness/multi-agent/planner replay scripts | No equivalent general executor replay | Supervisor histories can be inputs to a benchmark case | MINICODE_RUNTIME |
| Task Contract | User task/messages; Phase 9 design only | task_contract.json and governance flow, currently weak schema | Projection into runtime is shared | SUPERVISOR |
| Evidence Ledger | No formal evidence ledger | Hash/versioned formal Evidence Ledger | Runtime emits candidates and artifact refs | SUPERVISOR |
| Review Loop | Experimental task reviewer only | Bounded operational review state machine | Formal decision authority belongs to Supervisor | SUPERVISOR |
| Revision Loop | Runtime can execute another turn/child task | Determines REVISE and validates revision progression | Request contract shared; decision governance in Supervisor, execution in MiniCode | SHARED_CONTRACT |
| Human Review | ask_user tool/UI | Explicit user and ChatGPT final gates | Runtime user interaction is not formal approval | SUPERVISOR |
| Validation | Runtime schemas/tool/test results | ReviewResult, evidence, ledger and seal validation | Test execution is runtime; acceptance validation is governance | SUPERVISOR |
| Seal | None | Explicit user-requested formal seal | No runtime equivalent | SUPERVISOR |
| Hash Verification | Some execution/change hashes in experiments | Evidence hashes, event payload hashes, seal manifest hashes | ArtifactRef hash format must interoperate | SUPERVISOR |
| Budget | Local live-planner/eval budgets; Phase 9 hierarchical design | Review attempt/round/turn limits and usage aggregation | Root policy/allocation and durable usage acknowledgement cross boundary | SHARED_CONTRACT |
| Permissions | PermissionManager and pre-tool command checks | Reviewer sandbox/policy; required-change safety checks | Policy may be shared; execution enforcement stays local | MINICODE_RUNTIME |
| Provider Adapter | ModelAdapter, Anthropic and OpenAI-compatible real adapters | Internal native Codex reviewer/provider gate | Reviewer provider is not an execution Provider | MINICODE_RUNTIME |
| Model Router | Planned Phase 9 runtime layer | Reviewer route is fixed/allowlisted policy | Supervisor may set policy ceilings, not route Agent calls | MINICODE_RUNTIME |

### 3.1 Meaning of KEEP_SEPARATE

KEEP_SEPARATE does not mean “no correlation.” It means that forcing both implementations into one owner or one schema would erase important semantics. Examples:

- MiniCode runtime trace and Supervisor events.jsonl must correlate through IDs and ArtifactRef values but remain separate records.
- MiniCode's execution sandbox and Supervisor's read-only reviewer sandbox must each enforce their own process boundary.
- MiniCode's MCP client and Supervisor's MCP server may interoperate through a dedicated driver, but neither becomes the other project's core.

## 4. Ownership Boundaries

### 4.1 Target boundary

~~~mermaid
flowchart LR
    U[User / Benchmark Runner]
    TC[Acceptance Task Contract]
    AR[MiniCode AgentRuntime]
    AL[runAgentTurn / MultiAgentOrchestrator]
    MT[Model Router + Providers]
    TR[Scoped Tool Registry + PermissionManager]
    RT[Runtime Trace + Artifacts]
    IA[Versioned Integration Adapter]
    SR[Supervisor Review Port]
    EV[Evidence Extraction / Validation]
    RL[Review + Revision Governance]
    FL[Formal Run Ledger]
    SG[Human / Final Review / Seal]

    U --> TC
    TC --> AR
    AR --> AL
    AL --> MT
    AL --> TR
    AL --> RT
    RT --> IA
    TC --> IA
    IA --> SR
    SR --> EV
    EV --> RL
    RL --> IA
    RL --> FL
    FL --> SG
~~~

### 4.2 Rules

1. MiniCode is the only component allowed to expose execution tools to an Agent model.
2. Supervisor review requests are control-plane operations initiated by AgentRuntime/orchestration, never by model tool choice.
3. Supervisor may issue policy and revision decisions; it does not directly execute a tool or edit MiniCode workspace content.
4. MiniCode reports what physically occurred. Supervisor reports whether supplied evidence satisfies governance gates.
5. Formal ledger writes remain trusted Supervisor operations. MiniCode cannot append arbitrary run_event_v1 records.
6. Shared messages carry references and correlations, not internal object graphs from either repository.

### 4.3 Supervisor audit answers — CURRENT IMPLEMENTATION

#### 1. What input does Supervisor actually receive?

Production start_review accepts a strict object from src/mcp/reviewInput.mjs:21-28:

- task_id
- task_summary
- workspace_root
- evidence_paths (1–10 relative files)
- review_round (default 1)
- max_review_rounds (default 3, schema permits up to 10)

Provider, model, executable, base URL, sandbox, approval, environment, raw arguments, and prompt overrides are explicitly forbidden. Evidence is limited to 128 KiB per file and 512 KiB total by src/mcp/pathPolicy.mjs.

#### 2. What must the supervised executor provide?

For one MCP review job: a readable task summary, a canonical workspace inside allowed roots, selected evidence files, and a review round. For the complete governance workflow, the external coordinator must additionally create and update the task contract, operational loop, formal run, execution/revision results, formal evidence records, human/final review, and seal. MCP does none of those automatically.

#### 3. How is Evidence generated?

There are two disconnected paths:

- Review-input evidence is selected as paths, validated, read, and placed in an untrusted prompt. buildEvidencePlan() can prioritize files but does not hash or persist a formal manifest.
- Formal evidence is created only by explicit recordEvidence(), which records workspace-relative path, kind, role, version, ledger sequence, SHA-256, size, and timestamp, then appends EVIDENCE_RECORDED.

Current formal evidence source_runtime_reference is always null. The integration adapter must promote selected runtime outputs into durable artifacts, compute/validate references, and ask the Supervisor ledger to record them.

#### 4. How is Review triggered?

start_review validates the request, generates a UUID job_id, persists an initial diagnostic record, schedules ReviewJobManager work asynchronously, and immediately returns QUEUED. The caller polls get_review_status. The reviewer loads files, starts a native read-only Codex app-server thread, checks provider routing, runs one model turn, parses ReviewResult V1, and closes owned resources.

#### 5. How is Revision fed back?

ReviewResult V1 returns APPROVED, REVISE, BLOCKED, USER_REQUIRED, or ERROR plus findings and required_changes. completeReviewRound() gates the result, associates required changes with findings, detects repeated/no-effect revisions, and transitions to REVISE_REQUIRED or CODEX_APPROVED. Supervisor never performs the revision; a trusted executor must consume a structured revision request and submit new evidence.

#### 6. How is Seal decided?

sealRun() requires an explicit USER request, terminal execution status, CHATGPT_REVIEW lifecycle, Codex approval, user review completion, final ChatGPT PASS, and no unresolved P0/P1. It appends SEAL_REQUESTED and RUN_SEALED and writes a manifest over five formal files. It does not require execution PASS and does not call verifyEvidence.

#### 7. Which state is durable?

- MCP job JSON/attempt/result/error files are diagnostic artifacts, but the manager's job ownership is an in-memory Map and is not restored.
- Operational loop state.json, task_contract.json, transitions.jsonl, and round summaries are durable per file.
- Formal events.jsonl is authoritative; run.json, reports, and evidence manifest are derived. Unsealed views can be rebuilt; sealed mismatch fails closed.
- The three domains are not transactionally coupled.

#### 8. Which side effects are idempotent?

- Formal event append is idempotent only when the caller supplies the same stable event_id and identical semantic payload; mismatched reuse is rejected.
- Read status/health is side-effect free. Cancellation is bounded to an owned active controller.
- start_review is explicitly non-idempotent and has no caller operation key.
- Provider review turns, loop transitions, evidence version appends, and the multi-step seal do not provide request-level exactly-once behavior.

#### 9. Is MCP transport or core business logic?

MCP is a thin transport plus asynchronous single-review-job manager. The review bridge, bounded loop, and formal ledger are separate libraries and are not exposed by MCP. MCP is therefore replaceable as a transport driver, but the current schema is still coupled to local filesystem paths and process-local job ownership; it is not the complete cross-project contract.

## 5. Identity Contract

### 5.1 Design objective

One semantic identity must have one authority. The contract must not let MiniCode and Supervisor independently create different IDs called run_id for the same execution.

The minimum shared identity envelope is:

~~~json
{
  "schema_version": "minicode_supervisor_identity_v1",
  "task_id": "task-...",
  "run_id": "run-...",
  "session_id": "session-...",
  "agent": {
    "agent_id": "agent-...",
    "agent_role": "SUPERVISOR | EXECUTOR | REVIEWER | SINGLE"
  },
  "model_identity": {
    "provider": "openai-compatible",
    "model": "actual-model-id",
    "route_id": "optional-router-decision-id"
  },
  "review_id": "optional-supervisor-review-id",
  "parent_run_id": "optional-parent-run-id"
}
~~~

This is a conceptual contract, not an instruction to add a source file in this phase.

### 5.2 Authority and propagation

| Field | Creator/authority | Must cross boundary? | Rule |
|---|---|---|---|
| task_id | Supervisor-side Contract Admission authority | Yes | Created once while freezing TaskContract; the adapter only transports it and MiniCode never regenerates it for the same governed task |
| run_id | MiniCode AgentRuntime for each physical execution candidate | Yes | Supervisor uses this as subject/formal run ID or records it explicitly as subject_run_id; it must not create a second synonymous run ID |
| session_id | MiniCode session/UI | When present | Correlation only; never used as governance run identity |
| agent_id | MiniCode RuntimeContextFactory | On Agent-originated events/evidence | Stable within the run; a role name is not an ID |
| agent_role | MiniCode identity, constrained by accepted policy | Yes | Drives routing/tool scope and evidence attribution |
| provider/model/route | MiniCode at actual model attempt | On relevant events/evidence | Report actual route, not merely requested logical model |
| review_id/job_id | Supervisor | Yes, after review acceptance | Separate from run_id; one run may have multiple reviews |
| loop_id | Supervisor operational loop | Only as optional Supervisor reference | Internal operational identity; never aliases MiniCode run_id |
| formal_run_id | Shared run identity | Yes | Recommended to equal run_id; if legacy requires another ID, name it governance_run_id and carry both explicitly |
| parent_run_id | Creator of a new MiniCode child run, validated by Supervisor | Yes | References an immutable prior run; child receives a new run_id |

### 5.3 Required invariants

1. task_id and run_id are required at the integration boundary.
2. review_id is absent before Supervisor accepts a review and immutable afterward.
3. response review_id must equal the accepted job/review ID.
4. response review_round and max_review_rounds must equal the submitted operation and loop state.
5. every evidence/artifact reference carries task_id and run_id or is contained by an envelope that does.
6. provider/model identity is per actual attempt; fallback does not overwrite prior attempts.
7. parent_run_id cannot equal run_id.
8. a child relation is accepted only after the parent exists and its seal verifies.

Current code does not enforce invariants 3, 4, or 8. The V1 adapter must fail closed until the owning APIs are hardened.

### 5.4 Identity aliases and lifecycle

V1 uses these exact mappings:

| Native name | Shared name | Cardinality/lifetime |
|---|---|---|
| Supervisor MCP job_id | review_id | Exact alias in V1. One new review_id per accepted review round; never regenerated after acceptance |
| Supervisor formal_run_id | run_id | Must be the same value for a new integrated run. A legacy extra identifier, if unavoidable, is named governance_run_id and never substitutes for run_id |
| Supervisor loop_id | No alias; loop_id | One operational governance loop may reference the shared run; it remains Supervisor-internal metadata |
| MiniCode session_id | session_id | A session may contain multiple runs; never aliases task_id or run_id |

Lifecycle rules:

1. Contract Admission creates task_id and freezes TaskContract.
2. MiniCode AgentRuntime creates run_id when execution starts.
3. Supervisor records that same run_id as its formal subject run.
4. Each successful review submission creates one review_id; current MCP returns it under job_id, and the adapter persists job_id == review_id.
5. QUEUED/RUNNING/restart ambiguity never causes a replacement review_id.
6. A new review round gets a new review_id but retains task_id/run_id while unsealed.
7. A sealed correction gets a new run_id and later new review IDs; parent_run_id points to the old run.

If a restarted Supervisor returns UNKNOWN for a known review_id, that ID remains the correlation key with an ambiguous status. It is not discarded or reused.

## 6. Trace vs Evidence

### 6.1 Answer

**Trace is not Evidence.**

Trace answers “what the runtime observed, in what order, with which diagnostics and resource use?” Evidence answers “which immutable or reproducible facts support a contract claim?” Review Evidence answers “what did the reviewer examine and decide?” Seal Evidence answers “which governance record was frozen and with which integrity checks?”

### 6.2 Current formats

| Record family | Location | Primary purpose | Notable fields/behavior |
|---|---|---|---|
| Harness trace | MiniCode src/debug/harness-trace.ts | Agent Loop diagnosis/evaluation | Model request/response, messages, tool start/end, compaction; redaction support |
| Planner trace | MiniCode src/multi-agent/live-planner/types.ts | Live planner attempts/budget/failure diagnosis | Planner event types, usage and stability/badcase context |
| Multi-Agent trace | MiniCode src/multi-agent/types.ts and state-store.ts | Experimental orchestration history | run_id, orchestration events, checkpoints |
| Job diagnostics | Supervisor runtime/jobs | One asynchronous review transport job | job/attempt/result/safe error; not restart-rehydrated |
| Operational loop journal | Supervisor runtime/supervised_loops | Review/revision progression | loop state, transition sequence, round summaries |
| Formal events ledger | Supervisor runs/<run_id>/events.jsonl | Authoritative governance history | run_event_v1, fixed actors/types, payload hash and continuous sequence |
| Evidence manifest | Supervisor formal run | Versioned file evidence index | path, kind, role, version, SHA-256, size |
| Revision history | Supervisor loop and ledger | Findings, required changes, observable revision | Split between operational and formal stores |

The concrete field mismatch explains why a single schema is inappropriate:

| Format | Repeated/common fields | Useful unique fields | Important integration fields currently missing |
|---|---|---|---|
| HarnessTraceEvent | event_type, timestamp, run_id, sequence | turn_index, messages, model/tool/permission/compaction details | task_id, agent_id/role, explicit model identity object, artifact refs, evidence semantics |
| PlannerTraceEvent | event_type, timestamp | provider_id, model_id, prompt/request/attempt, latency, input/output tokens, parse/validation state | schema version, run_id, task_id, sequence, agent identity |
| MultiAgentTraceEvent | event_type, timestamp, run_id | plan/step IDs, attempts, counters, before/after state, failure stage | schema version, sequence, task_id, agent identity, structured model/usage/artifact refs |
| Supervisor run_event_v1 | schema, event_id, sequence, run_id, timestamp, event_type/status | actor, lifecycle transition, execution status, payload hash | session/agent/model/tool/latency/token fields; deliberately governance-oriented |

Across all families, event_type and timestamp recur; run_id/sequence recur only in some. None currently provides the complete cross-project identity plus ArtifactRef/evidence-candidate contract. That gap should be solved by a narrow export envelope, not by importing all optional fields into every event.

### 6.3 Four-layer definition

| Layer | Owner | Properties | Examples |
|---|---|---|---|
| Runtime Trace | MiniCode | High-volume, ordered, redacted, diagnostic, may include previews | model.request, tool.completed, retry, routing, budget reservation |
| Execution Evidence | MiniCode produces; adapter selects; Supervisor records | Minimal, durable artifact or assertion, hash/version/replay metadata | patch, changed-file set, test report, command result artifact |
| Review Evidence | Supervisor | Exact reviewed evidence set plus job/attempt/reviewer provenance and ReviewResult | findings, required_changes, reviewed manifest hash |
| Seal Evidence | Supervisor | Formal lifecycle, approvals, final-review record, seal manifest | events.jsonl, final report, final review, seal hashes |

### 6.4 Data flow

~~~mermaid
flowchart LR
    A[MiniCode Runtime Trace / AgentEvent]
    B[Runtime artifacts and bounded evidence candidates]
    C[Versioned Integration Contract]
    D[Supervisor evidence extraction and hash validation]
    E[ReviewResult / Contract Validation]
    F[Formal Ledger / Revision History]
    G[Human + Final Review]
    H[Seal]

    A --> B
    B --> C
    C --> D
    D --> E
    E -->|REVISE| C
    E -->|APPROVED| F
    F --> G
    G --> H
~~~

MiniCode AgentEvent must not be serialized directly as Supervisor run_event_v1. The latter has governance actors/types and intentionally lacks fine-grained Agent/model/tool events. The adapter promotes selected events and artifacts into evidence; it does not copy the entire trace.

## 7. Execution Event Contract

### 7.1 Contract role

AgentExecutionEvent, represented here as RuntimeEventEnvelope V1, is the smallest export surface from MiniCode. It is not the entire in-memory AgentContext and not a Supervisor ledger event.

~~~json
{
  "schema_version": "minicode_runtime_event_v1",
  "event_id": "evt-...",
  "event_digest": "SHA256-CANONICAL-EVENT",
  "producer": "minicode",
  "run_id": "run-...",
  "task_id": "task-...",
  "event_type": "tool.completed",
  "timestamp": "2026-09-20T00:00:00.000Z",
  "sequence": 42,
  "status": "COMPLETED",
  "session_id": "optional",
  "agent": {
    "agent_id": "agent-executor-1",
    "agent_role": "EXECUTOR"
  },
  "model_identity": {
    "provider": "deepseek",
    "model": "deepseek-coder",
    "route_id": "route-..."
  },
  "tool": {
    "call_id": "call-...",
    "name": "run_command",
    "outcome": "SUCCEEDED"
  },
  "artifact_refs": [],
  "usage": {
    "input_tokens": 0,
    "output_tokens": 0,
    "cost": null
  },
  "latency_ms": 18,
  "error": null,
  "payload": {}
}
~~~

### 7.2 Field classification and requirement level

| Field group | Fields | Requirement |
|---|---|---|
| Control plane | schema_version, event_id, event_digest, producer, run_id, task_id, event_type, timestamp, sequence | Required on every exported event |
| State-bearing control | status, attempt, revision_id, parent_run_id, task_contract_ref, operation_id | Required only when the event changes or acknowledges that state |
| Agent attribution | agent_id, agent_role | Required on Agent-originated events; absent is valid for run-root/system events |
| Model observability | provider, model, route_id, attempt, token usage, latency | Model identity required on physical model attempt/response; usage remains nullable when Provider does not report it |
| Tool observability | call_id, tool name, outcome, duration | Required on tool lifecycle events; tool input/output is not globally required |
| Evidence candidates | criterion_ids, artifact_refs, test_result_refs, validation_result_refs | Optional on ordinary trace; required when declaring an evidence candidate |
| Error metadata | stable code, category, retryable, safe summary, origin | Required on failed/blocked events; raw stack/secret-bearing response is excluded |
| Payload/ref | small versioned payload, artifact references | Optional and event-specific |

The schema must allow additive optional fields and reject a breaking major schema version. A producer sequence is scoped to (producer, run_id); a gap means incomplete observation, not automatic task failure.

### 7.3 Event taxonomy

A compact taxonomy is sufficient:

- run.started, run.completed, run.failed, run.blocked
- agent.started, agent.completed
- model.requested, model.responded, model.failed, model.fallback
- tool.requested, tool.authorized, tool.denied, tool.completed, tool.failed
- checkpoint.saved, checkpoint.restored
- artifact.produced, validation.completed
- budget.reserved, budget.acknowledged, budget.released, budget.exhausted
- candidate.completed
- revision.started, revision.completed

Review, approval, human gate, and seal events remain Supervisor governance events and are not impersonated by MiniCode.

### 7.4 ArtifactRef

~~~json
{
  "artifact_id": "artifact-...",
  "kind": "test_result",
  "relative_path": "artifacts/run-.../tests.json",
  "sha256": "UPPERCASE-HEX",
  "size_bytes": 12345,
  "media_type": "application/json",
  "produced_at": "2026-09-20T00:00:00.000Z",
  "producer": "minicode",
  "redaction_profile": "runtime-safe-v1"
}
~~~

The reference is evidence-candidate metadata, not proof by itself. V1 accepts **only a normalized workspace/evidence-bundle-relative path**:

- UTF-8 forward-slash path;
- not absolute;
- no empty, dot, or parent segments;
- resolved by the trusted Supervisor adapter against one canonical allowlisted bundle root;
- final real path must remain under that root after symlink/junction resolution.

URI schemes and remote artifact authorities are deferred from V1. Supervisor recomputes the hash, validates size/type/path policy, and only then creates a formal Evidence Ledger record.

### 7.5 Large Tool Result policy

Large Tool Results must not be inlined into RuntimeEventEnvelope:

- Inline only a bounded, redacted summary/preview.
- Store the complete result as an artifact under an explicit retention/redaction policy.
- Carry ArtifactRef plus SHA-256 and size.
- Do not allow arbitrary absolute path or caller-supplied URI dereference.
- If the complete value is unnecessary for an acceptance criterion, do not promote it to Evidence.

This fits existing behavior: MiniCode already replaces/budgets large tool results in src/agent-loop.ts and src/utils/tool-result-storage.ts, while Supervisor start_review already imposes strict file-count and byte limits.

### 7.6 Delivery and idempotency

V1 should assume at-least-once delivery:

1. event_id is stable across retry;
2. event_digest is SHA-256 over UTF-8 canonical JSON of the full event excluding event_digest; object keys are recursively lexicographically sorted, arrays retain order, and no insignificant whitespace is emitted;
3. receiver deduplicates by event_id plus event_digest;
4. same event_id/digest is a no-op; same ID/different digest is a collision and fail-closed contract error;
5. one run-scoped MiniCode TraceCollector allocates the monotonic sequence after receiving events from all Agents, so sequence is global within (producer, run_id), not per Agent;
6. V1 assumes one authoritative MiniCode runtime producer per run; future multi-process producers require a new stream/partition version rather than competing counters;
7. operation_id is mandatory for effectful review submission/cancellation;
8. durable acknowledgement is recorded before a reservation is released;
9. no transport retry may silently create a second Provider turn.

The current Supervisor formal ledger supports the event-ID form of idempotency. Current start_review does not; therefore adapter submission must fail closed on ambiguous delivery until Supervisor exposes durable operation-ID mapping.

## 8. Task Contract Boundary

### 8.1 Recommendation

Supervisor Task Contract should become the **pre-execution acceptance contract**, but its current implementation is not yet strong enough. src/loop/loopRuntimeStore.mjs:491-523 preserves arbitrary extra fields while validating only schema_version, loop_id, formal_run_id, task_id, and workspace_root.

TaskContract V1 should minimally define:

- schema_version, contract_id, task_id, created_at, immutable digest;
- objective and stable acceptance criterion IDs;
- required evidence class for each criterion;
- constraints and explicit out-of-scope items;
- permission-policy reference;
- budget-policy reference;
- allowed amendment process;
- optional parent/correction relation.

The full contract schema, durable record, freeze/amend rules, and validation are owned by the Supervisor governance boundary. A logical **Contract Admission** function in that boundary creates task_id and contract_id, obtains any required user approval, freezes the digest, and only then sends a read-only execution projection through the adapter. The adapter does not invent identity or edit criteria. MiniCode receives objective, criteria, constraints, policy references, task_id, and digest and must echo them on the run/candidate.

Ungoverned legacy SingleAgentMode may continue to create a local task identifier for local tracing, but that local-only ID cannot be promoted into a governed cross-system run without passing Contract Admission exactly once.

### 8.2 Data flow

~~~mermaid
sequenceDiagram
    participant U as User / Benchmark
    participant C as Contract Admission
    participant M as MiniCode Runtime
    participant I as Integration Adapter
    participant S as Supervisor

    U->>C: User Request
    C->>C: Freeze TaskContract V1 + task_id + digest
    C->>M: Runtime projection
    M->>M: Execute candidate under policy
    M->>I: Runtime events + artifact refs + candidate
    I->>S: Review submission bound to contract digest
    S->>S: Resolve/hash evidence; validate criteria
    S-->>I: APPROVED / REVISE / BLOCKED
    I-->>M: Structured revision request when correctable
~~~

### 8.3 Success semantics

| Term | Exact meaning | What it does not mean |
|---|---|---|
| MiniCode final answer | Agent Loop emitted a terminal candidate response | Criteria passed, reviewer approved, or run sealed |
| EXECUTION_COMPLETED | Runtime ended without an unhandled execution failure and produced a candidate/evidence set | Business success |
| EXECUTION PASS | Trusted validation says the execution result satisfies the declared execution checks | Human approval or immutable seal |
| Contract success | All mandatory acceptance criteria are supported by validated evidence | Seal automatically exists |
| Supervisor APPROVED | The reviewer accepted the supplied evidence for that review round | Business owner accepted; execution status must be PASS; seal complete |
| Business task SUCCESS | Product/Benchmark decision derived from contract validation and required gates | Synonym for Agent final text |
| SEALED | Governance history passed configured gates and was frozen | Successful execution; current Supervisor permits terminal FAIL/BLOCKED to be sealed |

MiniCode final output must therefore be labeled candidate, not SUCCESS, until the chosen acceptance policy completes.

### 8.4 Contract mutation

Acceptance criteria cannot be silently changed during revision. A material criterion change requires:

- a signed/attributed contract amendment with a new digest, if policy permits; or
- a new task/run relation.

This prevents a failing implementation from “passing” because the target moved after evidence was observed.

## 9. Budget Ownership

### 9.1 Judgment on the proposed split

The proposal “Supervisor defines limits/policy; MiniCode Runtime owns actual accounting” is **correct only for execution-side consumption**. It is incomplete for the integrated system because Supervisor itself starts real reviewer Provider turns and is the only component that can authoritatively observe their retries, token usage, and duration.

The recommended split is:

| Scope | Policy owner | Actual accounting owner |
|---|---|---|
| Root task/campaign ceiling | Supervisor Contract Admission/BudgetAuthority | Supervisor durable root-grant ledger; Benchmark reads but does not enforce |
| MiniCode model/tool/turn/router/fallback | Supervisor may cap; MiniCode grants stricter local limits | MiniCode BudgetManager |
| Supervisor review attempts/turns | Supervisor | Supervisor ReviewJobManager/loop |
| Revision allocation | Supervisor decision under remaining root budget | MiniCode for execution; Supervisor for follow-up review |
| Monetary cost | Price snapshot belongs to Benchmark policy | Each side reports usage/model; Benchmark computes comparable cost |

The missing execution component is a single-writer **BudgetAuthority** at the Supervisor governance boundary:

1. It durably owns the root task/campaign ceiling.
2. It atomically carves phase-level child grants for initial execution, review, revision, and sealed-child work.
3. MiniCode and Supervisor reserve individual physical calls only inside their granted child ceiling.
4. Each side returns a durable UsageAck; the BudgetAuthority closes/reclaims the child grant and is the only component allowed to issue more root allocation.
5. The Benchmark Runner is read-only with respect to enforcement and merely aggregates usage/cost metrics.

V1 does not require a cross-process transaction for every Provider call. Atomicity occurs when the single BudgetAuthority allocates non-overlapping child grants; local BudgetManagers enforce within them. If the authority is unavailable, no new child grant is issued, while already issued grants follow their expiry/recovery policy.

### 9.2 Hierarchical budget

~~~text
task budget
  ├─ initial execution grant
  │    ├─ model attempt reservations
  │    └─ tool/time reservations
  ├─ review grant
  │    └─ Supervisor attempt reservations
  ├─ revision grant N
  │    ├─ MiniCode revision execution
  │    └─ Supervisor re-review
  └─ optional sealed-child grant (still bounded by lineage/campaign policy)
~~~

MiniCode's Phase 9.2 reservation + durable acknowledgement design remains correct within its scope:

1. reserve before any Provider/tool side effect;
2. dispatch once;
3. durably acknowledge observed usage/outcome;
4. release only unused reservation;
5. recover pending reservations conservatively.

The cross-project contract adds BudgetGrant ID, parent allocation, expiry/deadline, dimensions, and durable usage acknowledgement. Neither side may reset a grant because it retried.

### 9.3 Preventing multiplicative amplification

| Retry source | Required rule |
|---|---|
| Provider retry | Every physical request consumes the same execution grant; retry limit is inside the root cap |
| Router fallback | Fallback is a new physical model attempt and consumes budget; logical task/agent ID stays fixed |
| Agent retry | New attempt number, same run budget unless a new explicit grant is issued |
| Supervisor internal review retry | Same review_id/operation reservation; current implementation already aggregates attempts within one job |
| Supervisor REVISE loop | New revision grant carved from remaining root budget; no full-budget reset |
| Transport retry | Same operation_id; no new review job unless durable status proves the original was not accepted |
| Sealed child correction | New run_id and explicit child grant, also counted against lineage/campaign ceiling |

Budget exhaustion maps to BLOCKED (or WAITING_HUMAN if policy permits an explicit extension), not to a fabricated FAILED execution.

## 10. Tool Permission Boundary

### 10.1 Ownership

ScopedToolRegistry remains a MiniCode Runtime component. Supervisor may provide:

- requested Agent role;
- named permission profile;
- deny-only policy constraints;
- task-specific allowlist ceiling;
- human policy decision.

MiniCode must enforce:

1. schema exposure filtering before Provider adapter construction;
2. role/capability authorization before tool input parsing/execution;
3. existing PermissionManager/user approval;
4. budget reservation;
5. sandbox/path/command enforcement;
6. runtime audit event.

A Supervisor policy may narrow a local role ceiling. It cannot grant a tool that the MiniCode deployment or user policy denies.

### 10.2 Why review is not a security boundary

- Review happens after tool side effects; it cannot undo shell/file/network actions.
- Supervisor can be unavailable or time out.
- Reviewer model output is untrusted and requires deterministic validation.
- Supervisor's own reviewer is deliberately read-only and is not positioned in MiniCode's pre-execution call path.
- MiniCode ToolRegistry currently exposes every registered tool schema to the Provider; therefore scope must be applied before adapter construction, as the Phase 9.2 design already recognizes.

The decisive contract test is not “reviewer later reported a violation.” It is “a denied tool never appeared in the Provider schema and its run body was invoked zero times.”

### 10.3 Control-plane exclusion

supervisor_health, start_review, get_review_status, and cancel_review are governance/control-plane operations. They must not be inserted into MiniCode ToolRegistry:

- src/mcp.ts:976-1074 wraps every discovered MCP descriptor as a ToolDefinition visible to the model.
- src/tools/index.ts:68-79 adds those definitions to the shared registry.
- The MCP client classes/interfaces are not exported as a dedicated control client.

V1 therefore needs a trusted SupervisorReviewPort outside ModelAdapter and ToolRegistry.

## 11. Review / Revision Integration

### 11.1 Candidate-to-review flow

1. MiniCode completes an execution candidate; it does not declare formal success.
2. AgentRuntime closes the candidate's ordered event range and materializes selected artifacts.
3. The adapter binds the candidate to task_id, run_id, contract digest, attempt, and immutable evidence-manifest digest.
4. Supervisor resolves allowlisted ArtifactRef values, recomputes hashes, records formal evidence, and starts a review using one durable operation_id.
5. MiniCode enters WAITING_REVIEW and does not blindly resubmit on an ambiguous response.
6. Supervisor returns a correlated terminal result.
7. APPROVED advances governance; REVISE generates a structured request; BLOCKED/WAITING_HUMAN preserves the candidate.

### 11.2 RevisionRequest V1

~~~json
{
  "schema_version": "minicode_supervisor_revision_v1",
  "revision_id": "revision-...",
  "review_id": "review-...",
  "task_id": "task-...",
  "run_id": "run-...",
  "review_round": 1,
  "revision_reason": "contract/evidence-grounded summary",
  "findings": [],
  "required_changes": [],
  "required_evidence": [],
  "previous_candidate_ref": {
    "artifact_id": "candidate-...",
    "sha256": "..."
  },
  "budget_grant_ref": "grant-...",
  "continuation_mode": "CONTINUE_UNSEALED"
}
~~~

Only validated findings, required_changes, original Task Contract, and policy are executable inputs. ReviewResult next_instruction remains display-only, matching Supervisor's current trust model.

### 11.3 Resume versus child run

| Prior state | Action | Identity |
|---|---|---|
| Candidate/review is unsealed and revision is part of the same accepted task | Continue the same run append-only; create a new attempt/evidence version | Keep run_id; new revision_id/attempt |
| Runtime crashed before completion | Resume from checkpoint after validating checkpoint/task/contract digest | Keep run_id |
| Prior run is SEALED | Never mutate it; create a correction/continuation child | New run_id plus parent_run_id |
| Task objective/acceptance materially changes | New task contract and normally a new task/run relation | New contract digest; do not disguise as resume |

### 11.4 Sealed parent invariant

A SEALED run must never be modified in place by MiniCode. The Supervisor ledger rejects ordinary sealed mutation, but current createRun() only records parent_run_id and arbitrary relation; it does not check that the parent exists, is sealed, or still verifies.

The integration workflow must:

1. verify the parent seal;
2. create a new MiniCode child run ID;
3. set parent_run_id and a controlled relation vocabulary;
4. record the parent's seal digest as child provenance;
5. verify the parent again after child creation;
6. leave all parent files untouched.

### 11.5 Integrated seal rule — V1 TARGET CONTRACT

For the cross-project V1 contract, evidence verification is a **mandatory pre-seal gate**, even though current Supervisor sealRun() does not enforce it:

1. Under the formal run lock, resolve every current evidence entry and call equivalent verification.
2. Produce a durable EvidenceValidationResult containing validation_id, run_id, evidence-manifest digest, verified entry IDs/versions, timestamp, status, and failures.
3. Persist it in the formal ledger through a versioned event/record before SEAL_REQUESTED. A proposed event name is EVIDENCE_VALIDATION_RECORDED; because current run_event_v1 has a fixed type list, implementation must explicitly version/negotiate this addition.
4. Seal requires the latest validation result to be PASS and to reference the exact evidence-manifest digest being sealed.
5. Any evidence change invalidates the validation and requires a new result.

Seal finalization also needs one stable seal_operation_id and an idempotent recovery path:

- Before RUN_SEALED, normal retries use the same operation ID and formal event IDs.
- After RUN_SEALED but before a valid manifest, external status is BLOCKED with reason SEAL_FINALIZATION_INCOMPLETE, not SEALED.
- A dedicated Supervisor finalizer may reconstruct deterministic materialized views/manifest from the already authoritative sealed ledger and complete the same operation without appending a second semantic seal event.
- MiniCode and the adapter may query/reconcile but may not bypass sealed mutation guards or write Supervisor files.
- External SEALED is emitted only after manifest existence and verification succeed.

Until Supervisor implements and tests this gate/recovery protocol, integration may exercise seal only as an offline/non-production experiment and must surface the current trust limitation.

## 12. Checkpoint vs Seal Semantics

| Property | Checkpoint / Resume | Sealed Parent Continuation |
|---|---|---|
| Purpose | Recover unfinished execution | Continue/correct after completed immutable governance history |
| Run ID | Same run_id | New child run_id |
| Parent ID | Not required | Required parent_run_id |
| Mutability | Existing unsealed run may append new state/events | Parent cannot change |
| Trigger | Crash, interruption, pause, recoverable process loss | New request/correction after seal |
| Validation | Checkpoint schema, sequence, contract digest, pending reservation reconciliation | Parent existence, seal manifest/integrity, relation policy |
| Evidence | New attempt may add versions in same run | Child records new evidence; parent evidence stays frozen |

MiniCode session resume is also distinct: it reconstructs a conversation transcript, not a complete runtime checkpoint with tools, budget reservations, or external review state.

The shared contract must reject:

- resume of a SEALED run;
- child continuation without verified parent seal;
- checkpoint whose Task Contract digest differs;
- reusing a prior review_id after a new child run is created.

## 13. MCP Integration Options

### 13.1 Comparison

| Option | Coupling | Implementation cost | Testability | Failure isolation | Future deployment | Protocol stability / current evidence |
|---|---|---:|---|---|---|---|
| A. MiniCode calls Supervisor via MCP | Medium | Low for one review job; high for full governance | Good tool-contract mocks; process/restart tests required | Good process isolation | Good for local stdio; possible remote MCP later | Four tools exist, but current input is path-bound, non-idempotent, missing run/agent identity, and does not expose loop/ledger |
| B. Direct TypeScript library import | High | Medium | Easy in-process unit tests, harder isolation tests | Poor: crash/config/dependency boundary is shared | Requires compatible package/runtime deployment | Supervisor is private ESM internals with no stable public package facade |
| C. HTTP/API contract | Medium-low | High now | Good contract and fault injection | Good | Best for independent/remote services | No current HTTP server, auth, or API lifecycle; would add an unneeded service surface in V1 |
| D. Independent event/message adapter | Lowest | Medium | Best: pure fixtures, fake port, transport conformance | Good when driver is isolated | Transport-pluggable | Matches independent repos and lets identity/evidence/status semantics stabilize before transport |

### 13.2 V1 recommendation

Choose **D: a trusted, versioned SupervisorIntegrationAdapter / SupervisorReviewPort** outside MiniCode's Agent/model/tool layers.

V1 means the shared contract and port are transport-independent and **do not depend on direct MCP availability**. Direct use of the current MCP surface is not a V1 prerequisite and is not enabled by this design. Only after the blockers below are fixed may a dedicated MCP driver become one conforming implementation of the already-frozen port.

Its minimum operations are conceptual:

~~~text
submitReview(ReviewSubmission, operation_id) -> ReviewAccepted(review_id)
getReview(review_id) -> ReviewStatus
cancelReview(review_id, operation_id) -> CancellationStatus
~~~

A later conforming driver may reuse MCP request/poll only after all of these prerequisites are met:

1. Supervisor has an explicit, least-privilege MiniCode workspace allowlist or a safer ArtifactRef resolver.
2. operation_id has durable request-to-job mapping and safe replay semantics.
3. task_id/run_id/contract digest are persisted and returned.
4. result review_id and round are checked against expected values.
5. unknown-after-restart has a reconciliation path.
6. the driver is not built through MiniCode createMcpBackedTools and never publishes control tools to the LLM.

Thus the architecture choice is D even if MCP later becomes one transport plugin. Selecting A directly today would incorrectly promote a narrow, process-local review API into the system contract.

### 13.3 Current MCP blockers

| Blocker | Code evidence | Required disposition |
|---|---|---|
| Cross-repo workspace rejected | src/mcp/pathPolicy.mjs:9-15,36-45; src/mcp/stdioServer.mjs:7 | Explicit trusted allowlist/artifact resolver; containment tests |
| No safe submit replay | src/mcp/toolContracts.mjs marks start_review non-idempotent; input has no key | Durable operation_id mapping |
| Old jobs become UNKNOWN after restart | ReviewJobManager only consults its in-memory Map | Rehydration/reconciliation or explicit terminal ambiguity |
| Identity not end-to-end | task_id is kept in internal input but not reviewer/public job; no run/session/agent fields | Versioned identity envelope |
| Result correlation incomplete | ReviewResult checks string/shape but not expected job/round | Equality invariants at adapter and Supervisor boundary |
| Governance core not exposed | MCP imports JobManager, not loop/ledger | Adapter coordinates trusted governance APIs; do not pretend review job equals seal workflow |
| MiniCode MCP is model-facing | src/mcp.ts and src/tools/index.ts wrap/add descriptors to ToolRegistry | Dedicated control client/driver |

## 14. Repository Strategy

| Strategy | Baseline isolation | Versioning | Drift risk | Deployment flexibility | Recommendation |
|---|---|---|---|---|---|
| A. Independent repos, protocol integration | Excellent | Explicit contract versions/fixtures | Controlled by compatibility gate | High | **Choose now** |
| B. Supervisor as MiniCode package/module | Medium | Package semver needed | Internal API coupling | Medium | Do not choose before a stable public core API exists |
| C. Monorepo | Lower organizational friction but shared change blast radius | Central | Low source drift, high release coupling | Medium | Premature; does not solve identity/evidence semantics |
| D. Copy Supervisor source into MiniCode | Poor | None | Very high fork drift | Low | Reject |

Keeping the repositories independent preserves two valuable properties:

- MiniCode can prove Single Agent/runtime parity independently.
- Supervisor can prove bridge/loop/ledger behavior independently.

The shared release gate becomes: both native suites pass at their pinned commits, then contract fixtures pass against both sides, then integration tests pass. Physical co-location would not remove the need for that gate.

## 15. Failure Semantics

### 15.1 Do not flatten state

The integration record should retain orthogonal axes:

~~~text
execution_status   = PENDING | RUNNING | COMPLETED | FAILED | BLOCKED | CANCELLED
review_status      = NOT_REQUESTED | WAITING_REVIEW | REVISE | APPROVED | BLOCKED | WAITING_HUMAN | CANCELLED | ERROR
transport_status   = IDLE | SUBMITTING | ACCEPTED | POLLING | UNAVAILABLE | AMBIGUOUS | FAILED
governance_status  = OPEN | WAITING_REVIEW | WAITING_HUMAN | APPROVED | SEALED | BLOCKED | CANCELLED
~~~

The user-facing projection may use FAILED, BLOCKED, WAITING_REVIEW, WAITING_HUMAN, REVISE, APPROVED, SEALED, or CANCELLED, but the underlying axes and origin code must be retained.

### 15.2 Scenario mapping

| Scenario | External status | Preserved lower-level meaning | Retry/action |
|---|---|---|---|
| Supervisor unavailable before submit is accepted | WAITING_REVIEW, then BLOCKED after policy deadline | transport UNAVAILABLE; execution candidate unchanged | Retry transport within one operation/deadline |
| Review submission response lost | WAITING_REVIEW or BLOCKED, never FAILED | transport AMBIGUOUS | Reconcile by operation_id; do not call non-idempotent start again |
| Review timeout while known job is running | WAITING_REVIEW | review job still authoritative | Continue polling/cancel per policy |
| Review terminal timeout/unknown after restart | BLOCKED or WAITING_HUMAN | governance cannot prove result | Human/reconciliation; no duplicate Provider turn |
| Evidence content is correctable/incomplete | REVISE | reviewer supplies required_evidence | New evidence version under bounded revision grant |
| Evidence manifest/hash/path is invalid | BLOCKED | integrity/protocol failure | Rebuild trusted package; do not review unverified bytes |
| Malformed runtime event | BLOCKED | quarantined contract violation | Reject event; retain prior durable state |
| Schema major mismatch | BLOCKED | compatibility failure | Upgrade/downgrade through explicit compatible version |
| MiniCode execution terminates with runtime/tool failure | FAILED | execution origin | Do not misreport as review failure; review optional only for failure analysis |
| MiniCode execution Provider unavailable | BLOCKED if infrastructure prevents execution; FAILED only when policy defines terminal execution failure | provider origin/attempts retained | Respect remaining budget/deadline |
| Supervisor reviewer Provider fails | WAITING_REVIEW during safe internal retry, then BLOCKED | review origin; MiniCode candidate remains | Do not mark Agent task FAILED |
| Review asks for revision | REVISE | validated findings/required changes | Execute bounded revision |
| Review repeatedly asks revision or no-effect/stall detected | WAITING_HUMAN after configured limit | Supervisor currently represents this as USER_REQUIRED/STALLED reason | Human decision; no unbounded loop |
| Root/relevant grant exhausted | BLOCKED; WAITING_HUMAN only if extension is allowed | BUDGET_EXHAUSTED | Preserve partial candidate and accounting |
| User cancels review | CANCELLED for review/governance | execution candidate is not rolled back | Release safe unused reservations; keep audit record |
| Reviewer accepts current evidence | APPROVED | review decision only | Proceed to remaining validation/human/seal gates |
| All governance gates and seal manifest complete | SEALED | immutable governance terminal | Any later correction is a child run |

Transport failure must never be translated into Agent task failure. Conversely, a successful MCP call says only that a review operation was accepted or queried; it does not say the task succeeded.

### 15.3 Native-to-shared status mapping

| Native Supervisor state/verdict | Shared state | External projection |
|---|---|---|
| Job QUEUED or RUNNING | review_status=WAITING_REVIEW | WAITING_REVIEW |
| Job CANCEL_REQUESTED | review_status=WAITING_REVIEW plus cancel_pending=true | WAITING_REVIEW |
| Job CANCELLED | review_status=CANCELLED | CANCELLED |
| Job FAILED after safe retries | review_status=ERROR, transport_status=FAILED | BLOCKED |
| ReviewResult APPROVED or loop CODEX_APPROVED | review_status=APPROVED | APPROVED |
| ReviewResult REVISE or loop REVISE_REQUIRED | review_status=REVISE | REVISE |
| Loop REVISING | execution_status=RUNNING, review_status=REVISE | REVISE until a new candidate is submitted |
| ReviewResult BLOCKED | review_status=BLOCKED | BLOCKED |
| ReviewResult USER_REQUIRED, needs_user, loop USER_REQUIRED/STALLED | review_status=WAITING_HUMAN | WAITING_HUMAN |
| ReviewResult ERROR | review_status=ERROR | BLOCKED, preserving reviewer_error origin |
| Formal RUN_SEALED plus valid manifest | governance_status=SEALED | SEALED |

REVISE_REQUIRED, CODEX_APPROVED, USER_REQUIRED, and ERROR are native/internal terms. The shared external vocabulary uses REVISE, APPROVED, WAITING_HUMAN, and BLOCKED respectively while retaining native status and reason in metadata.

### 15.4 Result vocabularies are orthogonal

| Scope | Vocabulary | Meaning |
|---|---|---|
| Generic event lifecycle | PENDING, RUNNING, COMPLETED, FAILED, BLOCKED, CANCELLED | Whether an operation/event lifecycle ended |
| Tool outcome | SUCCEEDED, FAILED, DENIED, CANCELLED | Physical tool call outcome |
| Execution validation | PASS, PARTIAL, FAIL, BLOCKED | Trusted checks over the completed candidate |
| Contract outcome | SUCCESS, FAILURE, UNDETERMINED | Acceptance criteria aggregate, computed only after required evidence validation |
| Review verdict | APPROVED, REVISE, BLOCKED, WAITING_HUMAN | Governance review projection |
| Governance closure | SEALED | Immutable history after gates; independent of contract SUCCESS |

Thus COMPLETED does not imply PASS; PASS does not by itself imply contract SUCCESS; APPROVED does not imply SEALED; and SEALED does not retroactively change a FAIL/BLOCKED execution.

### 15.5 Ambiguity, cancellation, and grant release

| Condition | Resubmit? | Grant handling | Can a later review be created? |
|---|---|---|---|
| Submit response lost, acceptance unknown | No automatic resubmit | Keep reservation pending until reconciliation/expiry; do not refund as unused | Only after durable proof of non-acceptance or explicit human override with a new operation ID |
| Known review_id becomes UNKNOWN after restart | No automatic resubmit | Mark review allocation ambiguous/consumed-pending | Only through reconciliation or explicit policy/human decision; old ID remains in audit |
| CANCEL_REQUESTED only | No | Keep grant reserved because Provider/cleanup may still be active | No |
| Durable CANCELLED with cleanup confirmed | Not the same operation | Ack observed usage and release only confirmed unused balance | Yes, if policy allows, using a new operation_id/review_id and referencing the same immutable candidate |
| Terminal review ERROR | Retry only if Supervisor retry policy proves cleanup and retains the same review_id; otherwise no | Ack actual attempts; unused balance handled by authority | A replacement review needs explicit policy/human decision and a new operation |
| User cancels the whole governance run | No | Close/release eligible grants after durable terminal acknowledgements | Only a new explicitly admitted run |

ReviewCancellation V1 must contain schema_version, operation_id, review_id, task_id, run_id, requested_by, reason, and timestamp. CancellationStatus must distinguish REQUESTED, CLEANUP_PENDING, CANCELLED, ALREADY_TERMINAL, and UNKNOWN; only CANCELLED is a durable terminal cancellation acknowledgement.

## 16. Metrics Provenance

| Metric | Source of Truth | Required Fields | Notes |
|---|---|---|---|
| Task Completion Rate | Benchmark Runner joining Task Contract validation, MiniCode outcome, and required governance gates | task_id, run_id, criteria outcomes, execution status, policy gate | Do not use SEALED alone because FAIL/BLOCKED can be sealed |
| First Pass Success | Supervisor review history; Benchmark aggregates | task_id, run_id, review_round, verdict, criteria result | Round 1 APPROVED with no revision; define whether human gate is additionally required |
| Failure Recovery | Benchmark Runner over both histories | stable attempt/revision IDs, failure origin/code, eventual outcome | Requires cross-system lineage, not one event |
| Token Cost | MiniCode for execution usage; Supervisor for reviewer usage; Benchmark price snapshot | provider/model, input/output/cache tokens, attempt, timestamp | Supervisor currently records tokens, not comparable currency cost |
| Latency | Each system for phase durations; Benchmark for end-to-end | timestamps, duration, operation/review IDs | Report execution, queue, review, revision, and wall-clock separately |
| Tool Failure Rate | MiniCode Runtime Trace | tool name/call ID, authorized, outcome, error category | Denied calls should be a separate security metric, not ordinary failures |
| Human Intervention | Supervisor governance history | WAITING_HUMAN/USER_REQUIRED reason, user review event | ask_user interactions can be a separate runtime UX metric |
| Revision Count | Supervisor operational/formal revision history | run_id, review_id, revision_id, round | Count real revisions, not transport retries |
| Review Approval Rate | Supervisor ReviewResult records | review_id, round, verdict, model identity | Distinguish per-review and per-task rates |
| Evidence Validation Rate | Supervisor verification result; Benchmark aggregates | evidence ID/version/hash, validation status/reason | Current verifyEvidence result is not a formal event by default; V1 contract needs a validation result artifact/event |

No single project should invent the aggregate metric locally. The Benchmark Runner joins immutable IDs and computes experiment definitions using a versioned metric policy.

## 17. Phase 9.2 Reassessment

| Runtime Foundation item | Decision | Supervisor-driven change |
|---|---|---|
| AgentIdentity | **KEEP** | Keep Runtime-owned identity and logical model/capabilities/permissions/budget profile. Export actual attempt model separately. Do not place review_id in long-lived AgentIdentity. |
| AgentContext | **MODIFY_BEFORE_IMPLEMENTATION** | Add immutable task_contract_ref/digest and optional parent_run_id/correlation view. Keep mutable review transport state outside the Agent kernel. |
| Unified Trace | **MODIFY_BEFORE_IMPLEMENTATION** | Rename/scope it explicitly as unified MiniCode Runtime Trace; add producer, event ID/sequence, ArtifactRef/evidence-candidate hooks. Do not unify it with Supervisor events.jsonl/Evidence Ledger. |
| BudgetManager | **MODIFY_BEFORE_IMPLEMENTATION** | Preserve hierarchy, atomic reservation, and durable ack; add BudgetGrant identity, operation/attempt correlation, and federated reporting. MiniCode remains authoritative only for execution consumption. |
| ScopedToolRegistry | **KEEP** | Keep strict role filtering and legacy SINGLE compatibility; explicitly exclude Supervisor control tools and allow Supervisor policy only to narrow access. |
| AgentRuntime facade | **KEEP** | Preserve runAgentTurn() as stable kernel. Candidate/evidence publication and SupervisorReviewPort are outer-mode responsibilities. |

No foundation item should be removed. The following are **DEFER** items, not part of the first Runtime Foundation implementation:

- a physical cross-repository trace collector;
- real Supervisor transport adapter;
- default CLI governance enablement;
- multi-model Supervisor/Executor routing;
- monorepo/package consolidation.

The existing docs/PHASE9_RUNTIME_FOUNDATION_DESIGN_SPEC.md needs a targeted design addendum before code implementation for:

1. shared ID authority;
2. Task Contract reference/digest;
3. Runtime Trace versus Evidence separation;
4. ArtifactRef/evidence promotion;
5. federated budget grants/acks;
6. checkpoint versus sealed-child semantics;
7. explicit control-plane exclusion from ToolRegistry.

Its stable-kernel, AgentRuntime facade, reservation/durable-ack, and scoped-tool principles remain sound.

## 18. Migration Roadmap

### Step A — Freeze Integration Contract V1

Scope:

- IdentityEnvelope
- TaskContract V1 and digest rules
- RuntimeEventEnvelope
- ArtifactRef and evidence promotion rules
- ReviewSubmission/Accepted/Status
- ReviewCancellation/CancellationStatus
- RevisionRequest
- BudgetGrant/UsageAck
- orthogonal failure/status model
- sealed-parent relation

Deliverables are specification, JSON examples/golden fixtures, compatibility rules, and threat/failure cases. No Provider or transport implementation.

Exit criteria:

- one authority per ID;
- required/conditional/optional fields documented;
- large payload/reference policy documented;
- duplicate/lost-response behavior documented;
- both repository owners approve fixtures.

### Step B — Amend and implement MiniCode Runtime Foundation

Implement internally behind compatibility defaults:

- AgentIdentity and modified AgentContext;
- Runtime Trace collector/emitter;
- hierarchical BudgetManager with durable reservations;
- ScopedToolRegistry;
- AgentRuntime facade whose SingleAgentMode delegates to runAgentTurn().

Risk control: no Supervisor dependency and no default CLI behavior change.

### Step C — Harden the Supervisor boundary

Before a real adapter:

- controlled workspace/artifact allowlist;
- durable operation_id -> review_id mapping;
- job identity persistence/rehydration or explicit reconciliation;
- expected review ID/round equality checks;
- stronger Task Contract acceptance schema;
- durable root BudgetAuthority/grant ledger;
- cancellation terminal-ack/release semantics;
- evidence-validation result persistence;
- parent seal validation;
- seal finalize/recovery design.

### Step D — Offline contract/conformance tests

Use fake MiniCode events/artifacts and fake review outcomes:

- version compatibility;
- path/hash/redaction;
- duplicate delivery/collision;
- lost response and restart;
- result correlation mismatch;
- cancellation/UNKNOWN/ambiguous-submit projection;
- revision limits;
- non-overlapping grant allocation and budget aggregation;
- pre-seal evidence validation and interrupted seal finalization;
- sealed parent rejection/child acceptance.

No MCP server or real Provider is needed.

### Step E — Single-Agent parity gates

Run only when an implementation phase permits tests:

- MiniCode native suite: preserve the existing 415-test baseline and direct runAgentTurn() behavior.
- Supervisor native suite: preserve the existing 209-test baseline.
- facade/direct parity, event observer non-interference, and tool schema parity.

### Step F — Supervisor Review E2E

Execute candidate -> evidence package -> review -> correlated decision with a fake/replay reviewer first, then a separately authorized real-review test. Verify cancellation, timeout, ambiguous submit, and restart behavior.

### Step G — Governed revision and seal E2E

Exercise:

- REVISE within an unsealed run;
- no-effect/stall;
- human gate;
- evidence verification;
- seal;
- immutable parent plus verified child correction.

### Step H — Multi-Model Supervisor/Executor

Only after single-Agent parity and governance E2E:

- Model Registry/Router;
- actual model-attempt identity;
- Supervisor/Executor/Reviewer roles;
- per-role scoped tools/budgets;
- fallback accounting.

### Step I — Benchmark

Pin contract, model/provider, policy, price, and metric versions. Compute the metrics in Section 16 without treating trace, review, or seal as interchangeable outcomes.

## 19. Problem Register — CURRENT GAPS TO V1 TARGET

All verification plans below are future work. None was executed during this read-only review.

| problem_id | symptom | root cause | risk | decision | verification_plan |
|---|---|---|---|---|---|
| INT-P001 | Current Supervisor stdio start_review rejects the MiniCode workspace | Default allowedRoots is only the Supervisor project root; stdioServer constructs the default manager | V1 MCP cannot work cross-repo as configured | Contract-first adapter; later add an explicit least-privilege workspace/artifact allowlist | Submit canonical MiniCode root; test sibling/parent/symlink/junction escapes fail |
| INT-P002 | Supervisor control operations would become model-callable if connected through MiniCode's normal MCP path | createMcpBackedTools wraps every remote descriptor as ToolDefinition and hydrateMcpTools adds it to ToolRegistry | LLM could start/cancel governance jobs and multiply reviews/cost | Dedicated trusted control-plane port; never publish Supervisor tools to Provider schema | Assert Provider tool schema contains no supervisor_* tools and denied handler invocation count is zero |
| INT-P003 | task/run/session/agent identities cannot be followed end to end | start_review carries only task_id; task_id is not in reviewer/public job projection; no run/session/agent fields | Wrong candidate/evidence can be reviewed or recorded | Freeze IdentityEnvelope and use one authoritative run_id | Round-trip golden fixture and deliberate cross-ID mismatch tests |
| INT-P004 | Structurally valid ReviewResult can carry the wrong review_id or round | Validator checks shape but not equality with expected job/loop state | Cross-job or stale-round result can advance governance | Adapter and Supervisor both enforce correlation invariants | Wrong review_id/round/max round must fail closed without transition |
| INT-P005 | A lost start_review response cannot be retried safely | start_review is non-idempotent, has no operation key, and each accepted call creates a UUID job | Duplicate real review, duplicate cost, ambiguous outcome | Durable operation_id -> review_id mapping before real integration | Lost-response replay returns same review_id; different payload under same operation ID collides |
| INT-P006 | Restarted Supervisor returns UNKNOWN for an existing job despite job.json | Job ownership truth is only the in-memory jobs Map; files are diagnostic | Orphaned review and unsafe duplicate submission | Add rehydration/reconciliation or represent ambiguity as BLOCKED/WAITING_HUMAN | Kill/restart at queued/running/completed boundaries and reconcile without a second Provider turn |
| INT-P007 | Runtime Trace may be mistaken for formal Evidence | Three MiniCode trace formats and Supervisor ledger all use event-like records | Unverified/noisy data could satisfy acceptance or enter seal package | Keep schemas separate; promote selected artifacts through a hash-validating extractor | Trace-only preview cannot satisfy a criterion; tampered artifact is rejected |
| INT-P008 | MCP review evidence, ReviewResult, loop state, and formal Evidence Ledger do not connect automatically | JobManager, loop, and ledger are independent libraries/stores | Review can complete without durable evidence/governance history | Trusted adapter coordinates durable acknowledgement sequence | Crash matrix around each write; reconciliation detects and resumes/fails closed |
| INT-P009 | task_contract.json can exist while lacking objective/criteria/evidence semantics | Current validator checks only schema and identity/cross-reference fields | False acceptance contract and moving success definition | Define strong TaskContract V1 with immutable digest and stable criterion IDs | Missing/duplicate criteria, changed digest, and invalid evidence class tests |
| INT-P010 | Provider retry, router fallback, Agent retry, review retry, and revision can each allocate their own full limit | Budgets are currently local/distributed; no root grant identity spans both systems | Multiplicative token/cost/latency blow-up | Hierarchical root grants, reservations, attempt accounting, and dual-side usage acknowledgements | Combined fallback + Provider retry + review retry + revision never exceeds root cap |
| INT-P011 | Supervisor review can report unsafe tool use only after it happened | Review is post-execution and Reviewer is not in MiniCode pre-tool path | Irreversible side effect before governance response | MiniCode ScopedToolRegistry and PermissionManager remain enforcement boundary | Denied role never sees schema and tool body is never invoked |
| INT-P012 | Child run can cite a missing/unsealed/tampered parent | createRun records parent_run_id/relation but does not validate them | Invalid lineage and false “sealed continuation” | Adapter verifies parent seal before/after child creation and uses controlled relation values | Missing/unsealed/tampered parent blocks child; parent bytes remain unchanged |
| INT-P013 | A run can seal without current evidence-file verification | seal prerequisites do not call verifyEvidence or require nonempty evidence | Seal may freeze a governance package whose external evidence files changed/missing | Add explicit evidence verification result as a seal prerequisite/policy | Modify/delete evidence after record; seal must fail under integrated policy |
| INT-P014 | Crash after RUN_SEALED but before SEAL_MANIFEST write leaves a sealed, unloadable run | Seal is multiple durable steps rather than one recoverable finalize protocol | Permanent fail-closed run or temptation to bypass immutable guard | Design idempotent seal finalize/recovery before production integration | Fault injection after each seal step; recovery completes same seal without new semantic events |
| INT-P015 | Seal verification can trust an incomplete/malformed manifest | Verifier iterates declared hashes but does not enforce schema, run ID, final sequence, fixed five-file set, or authenticity | False sense of archive integrity | Treat current seal as local integrity only; harden schema/completeness and document trust root | Remove a hash entry/change metadata; verifier must reject |
| INT-P016 | The same words APPROVED, SUCCESS, COMPLETED, and SEALED may be flattened | Runtime, reviewer, business, and governance states have different purposes | Incorrect benchmark and user reporting | Preserve orthogonal statuses and explicit projection rules | Scenario table tests ensure transport/review/seal never overwrite execution truth |
| INT-P017 | Large Tool Results could leak secrets or exceed transport/reviewer bounds | Naive event/evidence unification would inline payloads; Supervisor has strict byte limits | Leakage, truncation, unstable review | Bounded redacted previews plus ArtifactRef/hash | Oversized/secret fixture produces ref, redacted preview, and valid resolver limits |
| INT-P018 | MCP schema permits max_review_rounds up to 10 while operational loop requires exactly 3 | Review transport schema and loop invariant evolved separately | Contract accepted at transport but rejected by governance | Shared policy advertises one negotiated supported range; adapter validates before submit | Values 1, 3, and 10 checked against negotiated capability; no late mismatch |
| INT-P019 | Loop state, summaries, and transition journal can diverge on crash | Transition persists multiple files without a transaction; stale exclusive locks have no lease recovery | Fail-closed operational run requiring manual recovery | Define reconciliation and lock recovery policy without weakening ledger authority | Fault injection per write boundary and stale-lock ownership tests |

## 20. Architecture Decision Register

| decision_id | context | options | chosen option | reason | tradeoff |
|---|---|---|---|---|---|
| INT-ADR-001 | Two stable repositories need integration | Independent repos; package; monorepo; copy source | Independent repos via versioned contract | Preserves native baselines and deployment isolation | Contract fixtures and compatibility governance are required |
| INT-ADR-002 | Execution and governance responsibilities overlap in terminology | Merge runtimes; Supervisor executes; explicit boundary | MiniCode Runtime executes; Supervisor governs | Matches real code and trust boundaries | Integration coordinator must join outcomes |
| INT-ADR-003 | V1 communication choice | Direct MCP; TS import; HTTP; independent adapter | Contract-first independent adapter; MCP may be a later driver | Current MCP is too narrow, path-bound, non-idempotent, and model-facing in MiniCode | One new port/driver abstraction will eventually be needed |
| INT-ADR-004 | Multiple event formats exist | One mega-schema; copy Supervisor schema; keep layers | Separate RuntimeEvent, Evidence, and formal ledger schemas linked by IDs/refs | Preserves semantic authority and controls volume | Requires explicit evidence promotion |
| INT-ADR-005 | Both systems use run/job/loop IDs | Independent synonymous IDs; shared run ID; mapping only | MiniCode creates execution run_id; Supervisor creates review_id; formal record binds the same shared run identity | Avoids untraceable duplicate run meanings | Legacy Supervisor names may need explicit governance_run_id mapping |
| INT-ADR-006 | Success must be defined before execution | Agent decides; Reviewer decides; acceptance contract | Strong pre-execution TaskContract V1 | Makes evaluation stable and revisions auditable | Contract admission becomes a real component/gate |
| INT-ADR-007 | Budget facts are observed in both processes | MiniCode accounts all; Supervisor accounts all; federated with one grant authority | Supervisor BudgetAuthority durably partitions root grants; each side accounts physical calls inside its grant; Benchmark is read-only | Prevents overlapping allocation while respecting what each side can observe | Durable grant/usage acknowledgements and price policy are needed |
| INT-ADR-008 | Tool safety could be reviewed or enforced | Post-review; Supervisor proxy; MiniCode pre-execution | MiniCode ScopedToolRegistry/PermissionManager enforce | Only pre-execution enforcement can prevent side effects | Supervisor policies must be translated and tested |
| INT-ADR-009 | Revision after seal is required | Mutate sealed run; reopen; create child | Immutable parent plus new verified child run | Matches existing sealed mutation guard and audit semantics | Lineage/budget metrics span multiple run IDs |
| INT-ADR-010 | Existing Agent kernel is stable | Replace runAgentTurn; fork a new loop; facade | Keep runAgentTurn and add AgentRuntime facade | Lowest Phase 8 compatibility risk | Outer context/event/budget plumbing must remain observational by default |
| INT-ADR-011 | Tool Results can be large/sensitive | Inline all; omit; artifact reference | Bounded redacted summary plus content-addressed ArtifactRef | Meets evidence and transport limits without losing reproducibility | Artifact lifecycle/resolver policy must be implemented |
| INT-ADR-012 | Failures occur in execution, transport, review, and governance | One status; exceptions only; orthogonal axes | Orthogonal state axes with stable external projection | Prevents transport outage from becoming task failure | Consumers must handle more structured state |
| INT-ADR-013 | Checkpoint and sealed continuation both “resume work” | One resume API; distinct semantics | Same-run checkpoint resume; new-run sealed continuation | Preserves immutability and recovery meaning | UX must explain the distinction |
| INT-ADR-014 | Governance operations could be model tools | Expose MCP; hide selected tools; trusted caller | Never model-expose governance controls | Deterministic authority and budget safety | Requires a dedicated control client rather than existing helper |

## 21. Risks

### 21.1 Top three integration risks

1. **Duplicate or misattributed governance work.** Missing operation idempotency, restart rehydration, and result-ID equality can duplicate paid review turns or attach a valid result to the wrong run. This is the highest V1 blocker.
2. **False assurance from conflated telemetry/integrity semantics.** Treating Trace as Evidence or SEALED as SUCCESS can produce invalid benchmark conclusions and governance claims. Current seal/evidence verification gaps increase this risk.
3. **Safety and budget regression at the boundary.** Publishing Supervisor controls to the model, moving tool permission enforcement out of MiniCode, or letting each retry layer reset budget creates both security and cost amplification.

### 21.2 Additional risks

- Three Supervisor persistence domains can diverge across a crash.
- A sealed parent relation is currently a workflow convention, not a low-level invariant.
- Path-based evidence transport couples review to local filesystem trust and limits future deployment.
- Redaction rules may differ between runtime trace, review evidence, and final reports.
- Provider/model identity can be misleading if only the logical route, not the actual fallback attempt, is recorded.
- Phase 8 behavior can regress if context/budget/trace changes are inserted directly into runAgentTurn() instead of wrapped with compatibility defaults.
- The historical 415/415 and 209/209 gates do not cover cross-repository contracts; new offline fixtures are essential.

### 21.3 Evidence index for the highest-impact conclusions

| Conclusion | Primary code/document evidence |
|---|---|
| MiniCode stable kernel/model/tool flow | MiniCode src/agent-loop.ts:117-715; src/types.ts:92-94; src/tool.ts:43-132 |
| MiniCode MCP descriptors become model tools | MiniCode src/mcp.ts:976-1074; src/tools/index.ts:68-79 |
| Supervisor exactly four MCP tools | Supervisor src/mcp/server.mjs:19-82; src/mcp/toolContracts.mjs |
| start_review narrow strict input | Supervisor src/mcp/reviewInput.mjs:4-70 |
| Default allowed root blocks MiniCode | Supervisor src/mcp/pathPolicy.mjs:9-15,36-45; src/mcp/stdioServer.mjs:7 |
| Job state is process-local | Supervisor src/mcp/jobManager.mjs:37-64,123-148; docs/MCP_PROTOCOL.md:208-211 |
| Review/revision behavior | Supervisor src/loop/supervisedLoop.mjs:255-415,418-485 |
| Loop/task persistence and weak Task Contract validation | Supervisor src/loop/loopRuntimeStore.mjs:375-447,491-549,622-644 |
| Formal event integrity/idempotency | Supervisor src/ledger/runEvents.mjs:3-140; src/ledger/runLedger.mjs:491-542 |
| Evidence record/hash | Supervisor src/ledger/runEvidence.mjs:37-139; src/ledger/runLedger.mjs:178-217 |
| Seal gates and sealed mutation | Supervisor src/ledger/runLedger.mjs:406-446,720-738 |
| Seal manifest trust boundary | Supervisor src/ledger/sealManifest.mjs:13-59; docs/SECURITY_MODEL.md |
| Three separate persistence paths | Supervisor docs/ARCHITECTURE.md, especially Scope/Component/Recovery sections |

## 22. Recommended Next Action

The **only recommended next task** is:

> Freeze and review MiniCode–Supervisor Integration Contract V1, with shared golden fixtures and offline compatibility/failure cases, before implementing either a Runtime adapter or transport.

That task should produce:

- ID authority/invariant table;
- TaskContract V1;
- RuntimeEventEnvelope V1;
- ArtifactRef/evidence promotion contract;
- ReviewSubmission/Status/RevisionRequest;
- ReviewCancellation/CancellationStatus;
- BudgetGrant/UsageAck;
- failure/status semantics;
- parent/child and checkpoint/seal rules;
- compatible and deliberately invalid fixtures consumable by both repositories.

Exit only when both sides agree on field requirements, idempotency, correlation, version negotiation, redaction, and failure behavior. Do not start by enabling MiniCode's current MCP ToolRegistry against Supervisor.

### Review completion statement

- MiniCode source/configuration: not modified.
- Supervisor source/configuration: not modified.
- Supervisor repository: no file written.
- Only new artifact: docs/PHASE9_MINICODE_SUPERVISOR_INTEGRATION_REVIEW.md in the MiniCode repository.
- Tests/Provider/MCP/Docker: not run.
- Git commit: not created.
