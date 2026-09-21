# Phase 9.2.4 Scoped Tool Permission Implementation

Date: 2026-09-21
Repository: `D:\MiniCode\minicode-reproduction\source`
Baseline commit: `b6a24a77ec9e8344952d11e71eb95105d20e728d`
Baseline regression: 75 suites / 474 tests passed

## 1. Motivation

Identity answers who is executing, Budget limits how much execution may occur,
and Runtime Trace records what occurred. None of those components determines
which tool an Agent may see or execute. The legacy `PermissionManager` is also
not an Agent-role authorization layer: it asks for path, command, and edit
approval inside individual tool implementations.

Phase 9.2.4 adds a Runtime-owned, fail-closed tool scope above the existing
registry. It uses one immutable predicate for Provider visibility and Runtime
execution enforcement, binds every decision to `AgentIdentity`, preserves the
existing resource-level approvals, and leaves the stable Agent Loop untouched.

## 2. Existing Tool Architecture

The audited main Agent flow before this phase is:

~~~text
createDefaultToolRegistry()
  -> 12 built-in ToolDefinition objects
hydrateMcpTools()
  -> dynamic tools added to the same root ToolRegistry
Provider adapter constructed with root ToolRegistry
  -> registry.list() produces Provider tool schemas on each request
runAgentTurn()
  -> args.tools.execute(name, input, ToolContext)
ToolRegistry.execute()
  -> find -> Zod validation -> ToolDefinition.run
  -> optional legacy PermissionManager inside path/edit/command tools
~~~

The twelve built-ins registered by `src/tools/index.ts` are `ask_user`,
`list_files`, `grep_files`, `read_file`, `write_file`, `modify_file`,
`edit_file`, `patch_file`, `run_command`, `load_skill`, `web_fetch`, and
`web_search`. MCP hydration can add `mcp__<server>__<tool>` plus the resource
and prompt helper tools.

`ToolRegistry.list/find/execute` are in `src/tool.ts`. Provider schema exposure
uses `list()` in both `src/anthropic-adapter.ts` and
`src/real-agent/adapters.ts`; the physical dispatch boundary is
`args.tools.execute()` in `src/agent-loop.ts`; the final side-effect boundary is
`ToolDefinition.run()` in `ToolRegistry.execute()`.

The existing `PermissionManager` in `src/permissions.ts` remains a narrower,
mutable user-approval mechanism. A user approval cannot enlarge the new role
scope. `PlanStep.allowedTools` also remains planning input, not an enforcement
boundary.

## 3. Permission Ownership

MiniCode Runtime owns:

- evaluation of the effective tool scope;
- the tool definitions visible to a model;
- the execution-time authorization check immediately before Budget/tool
  dispatch;
- permission-denial Runtime facts.

A future Supervisor may supply a high-level policy or assignment. It cannot
bypass MiniCode enforcement or turn an Agent-requested tool name into a grant.
No Supervisor transport, external permission service, or enterprise IAM was
added.

## 4. PermissionContext Design

`src/runtime/permission/permission-context.ts` defines schema version 1:

~~~ts
type PermissionContext = Readonly<{
  schema_version: 1
  agent_id: string
  agent_role: 'assistant' | 'supervisor' | 'executor' | 'reviewer'
  allowed_tools: readonly string[]
  denied_tools: readonly string[]
  policy_version: string
}>
~~~

Creation validates identity and bounded tool/policy names, sorts and
deduplicates both lists, and deeply freezes the arrays and value. Serialization
is canonical for an equivalent input; parsing is strict. An overlap is legal
because explicit deny always wins.

`PermissionContext` is deliberately not inserted into `AgentContext`.
`AgentContext` remains the small immutable identity/run value established in
Phase 9.2.1, while permission is an optional execution-policy sidecar owned by
`ScopedToolRegistry`. Construction and `AgentRuntime` both require exact
`agent_id`, `agent_role`, Run identity, and `TraceCollector` association. This
keeps future trace/budget/permission services out of a giant context object.

Agent capabilities remain descriptive routing information. They never grant a
tool.

## 5. ToolScope Design

`ToolScope` is a catalog-bound immutable value containing sorted registered,
allowed, and denied tool names. Its functional `allow()` and `deny()` methods
return a new scope. `canExecute(name)` is true only when all three conditions
hold:

~~~text
name is in the frozen registered snapshot
AND name is explicitly allowed
AND name is not explicitly denied
~~~

Consequently an unknown name, a late registry addition, or an unlisted tool is
denied. Calling `allow()` cannot erase a previous explicit deny.

## 6. ScopedToolRegistry Design

`ScopedToolRegistry` extends the concrete legacy `ToolRegistry` surface so it
can be passed to current Provider constructors and to `runAgentTurn()` without
changing either interface. It creates a detached snapshot of the catalog it is
given; the composition contract requires callers to finish MCP hydration first.
It exposes:

- `listAvailableTools()` for the immutable visible set;
- `list()` as a defensive-copy compatibility method;
- `resolveTool()` / `find()` using the same predicate;
- `checkPermission()` with `ALLOWED`, `PERMISSION_DENIED`, or
  `TOOL_NOT_FOUND` classification;
- `execute()` with an authorization check before delegation.

Registry mutations (`addTools`, `setMcpServers`, and `addDisposer`) are rejected.
Tool definition shells and their JSON input schemas are copied and frozen; an
independent non-owning executor runs those same captured definitions. Replacing
a same-name definition in the mutable root registry therefore cannot create a
visibility/execution mismatch. The scope does not own the root registry's
MCP/resource disposer. A derived scope may replace only its captured execution
delegate while preserving the original catalog and predicate; `AgentRuntime`
uses this seam to put the Budget wrapper inside the permission gate.

## 7. Visibility Control

Current Provider adapters retain the registry passed to their constructor.
Therefore a strict composition must use this order:

~~~text
create root ToolRegistry
  -> hydrate MCP tools
  -> create immutable ScopedToolRegistry snapshot
  -> createScopedModelSession(scope, trusted modelFactory)
  -> construct Provider/model from the supplied scoped registry
  -> pass the same scoped registry to AgentRuntime/runAgentTurn
~~~

The model then receives only `scoped.list()`. A Provider already constructed
with the root registry cannot be made safe merely by replacing
`runAgentTurn(args.tools)` later. `createScopedModelSession()` records the exact
model/scope pairing, and `AgentRuntime` rejects both an unbound model with a
scope and a scoped model paired with a root registry. The factory is a trusted
composition contract: Runtime cannot introspect an arbitrary Provider object or
prove that a malicious factory did not ignore its supplied argument.

The default CLI and TTY composition are intentionally not opted in during this
phase, so their behavior and schemas remain unchanged.

## 8. Runtime Enforcement

`ScopedToolRegistry.execute()` performs catalog lookup, role-ceiling evaluation,
explicit-deny evaluation, and allow-list evaluation before calling any wrapped
registry. A fabricated call therefore cannot bypass model visibility.

With Budget enabled, `AgentRuntime` preserves the scope and replaces only its
inner delegate:

~~~text
ScopedToolRegistry
  -> permission PASS
  -> BudgetedToolRegistry
  -> budget PASS / reserve
  -> detached snapshot ToolRegistry executor
  -> Zod validation
  -> legacy PermissionManager where applicable
  -> ToolDefinition.run
~~~

A permission rejection does not reserve or consume `tool_calls`. An allowed
call with exhausted Budget is stopped before `ToolDefinition.run`. Without a
scope, the Runtime and direct kernel paths retain their former behavior.

`AgentRuntime` treats `PermissionDenied` like other Runtime control outcomes:
it closes an open tool operation as `BLOCKED`, closes the run as `BLOCKED`,
does not emit `ERROR_OCCURRED`, and rethrows the typed outcome. No change was
made to `runAgentTurn()`.

## 9. Role Permission Matrix

The matrix uses only names present in the audited tool catalog. Default means
the scope created without a trusted assignment/additional grant.

| Runtime role | Default visible/executable tools | Trusted policy may additionally grant | Default denial |
|---|---|---|---|
| `assistant` | Current hydrated full-catalog snapshot, including current MCP tools | Explicit deny may narrow it | Unknown and late-added tools after snapshot |
| `supervisor` | `read_file`, `list_files`, `grep_files` | `ask_user`, `load_skill` | File mutation, shell, Web, MCP, unknown |
| `executor` | `read_file`, `list_files`, `grep_files` | Exact registered write/edit/patch tools and `run_command`; Web/MCP only by exact explicit grant | Assignment/policy omissions, `ask_user`, `load_skill`, unknown, late additions |
| `reviewer` | `read_file`, `list_files`, `grep_files` | No additional current built-in; a future dedicated artifact inspector requires a versioned policy change | Mutation, shell, network, MCP, unknown |

The executor default is deliberately read-only until a trusted assignment adds
the tools needed for that execution. Scoped `assistant` is a managed
full-catalog snapshot, not the Design Spec's dynamically shared `legacy-full`
registry and not a claim of strict role isolation. The unchanged, unscoped
default CLI remains the true legacy-full path.

## 10. Trace Integration

Permission facts reuse the finite RuntimeEvent v2 vocabulary rather than
creating a governance Evidence type:

~~~text
event_type: STATE_CHANGED
status: BLOCKED
task_id / run_id / session_id: from TraceCollector
agent_id / agent_role: from the bound AgentIdentity
tool_name: rejected exact name
error_metadata.code: PERMISSION_DENIED
permission_metadata.action: TOOL_PERMISSION_DENIED
permission_metadata.policy_version: bounded policy version
permission_metadata.reason: EXPLICITLY_DENIED | NOT_ALLOWED | ROLE_CEILING
~~~

The tool input, output, secrets, and Evidence fields are absent. A trace write
is best effort: failure marks Trace incomplete but never turns a denial into an
allow. The Agent Loop bridge subsequently closes its already-open
`TOOL_CALLED` operation with `TOOL_COMPLETED/BLOCKED`.

These are MiniCode Runtime facts. Evidence selection, validation, ledger
admission, review, and sealing remain Supervisor responsibilities.

## 11. Failure Semantics

| Condition | Runtime classification | Run effect in managed Runtime |
|---|---|---|
| Registered tool outside effective scope | `PermissionDenied`, code `PERMISSION_DENIED`, non-retryable | `BLOCKED`; no tool dispatch and no `ERROR_OCCURRED` |
| Name absent from frozen catalog | `ToolNotFound`, code `TOOL_NOT_FOUND` | `FAILED`; distinct from permission and tool body failure |
| Registered/allowed tool body or validation failure | Existing `ToolResult { ok: false }` / `TOOL_CALL_FAILED` | Legacy Agent behavior remains in control |
| Allowed tool with exhausted Budget | `BudgetExceeded` / `BUDGET_EXHAUSTED` | `BLOCKED` before tool dispatch |

Permission denial is not a `TOOL_FAILURE`, and tool implementation failure is
not retroactively labelled a permission denial. Existing tool/schema failures
remain the legacy structured boundary `ToolResult { ok: false }` plus
`TOOL_CALL_FAILED`; no Tool implementation signature was changed.

The frozen Design Spec section 7.3 recommended returning a compatible failed
`ToolResult` for permission denial. V1 implementation deliberately supersedes
that recommendation in strict managed scopes with a typed `PermissionDenied`
control outcome. A failed ToolResult would be classified by the unchanged
kernel as ordinary tool failure and the model could continue, preventing
Runtime from closing Tool/Run as `BLOCKED`. The tradeoff is explicit: a denied
strict-scope call ends that managed run and does not append a tool-result message.
Unscoped legacy behavior is unchanged. Decision D013 records this evolution.

## 12. Test Results

The pure offline suite `test/runtime-permission.test.ts` adds 25 tests covering:

- immutable deterministic PermissionContext serialization and validation;
- ToolScope allow, deny precedence, and unknown fail-closed behavior;
- four-role defaults and an unbypassable role ceiling;
- identical `list/find/resolve/check/execute` predicates;
- execution-time denial and independent unknown-tool classification;
- bounded denial Trace, Trace-failure isolation, and AgentRuntime `BLOCKED`
  closure;
- Permission-before-Budget ordering, exhausted Budget, and successful exact
  accounting;
- Provider factory binding to the scoped registry, late-addition isolation,
  bidirectional model/registry pairing, same-name replacement isolation, actual
  default-catalog drift, and root-disposer ownership;
- no-scope Agent parity and unchanged legacy ToolRegistry failure behavior.

Validation record:

| Gate | Result |
|---|---|
| Before full suite | 75 suites / 474 passed |
| `npm run check` | Passed |
| `npm run lint` | Passed |
| Permission tests | 25/25 passed |
| After full suite | 76 suites / 499 passed |

No Provider, network, MCP, Docker, or Supervisor process was used.

## 13. Risks

1. Provider visibility is safe only when a trusted model factory uses the
   scoped registry before model construction. Pairing prevents accidental
   miswiring, but Runtime cannot inspect a Provider's private closure.
2. The default CLI, TTY shortcut, and legacy Multi-Agent composition still use
   their existing root registries because this phase forbids CLI/kernel/MCP
   migration. This is a Foundation, not a claim of global rollout.
3. The catalog has no read-only/mutation/network metadata. V1 therefore uses
   exact audited names and treats unknown/late tools as denied.
4. Strict scopes must be built after MCP hydration. A post-snapshot addition is
   intentionally unavailable until a new scoped run is composed.
5. In-memory PermissionContext is immutable and serializable, but a future
   Supervisor-supplied policy still needs authenticated admission and version
   negotiation.
6. V1 captures an immutable in-process catalog snapshot but does not yet emit a
   durable catalog hash/version or a success event. Those are evolution items,
   not claims of this phase.
7. `permission_metadata` is an additive optional field in internal RuntimeEvent
   v2 during the non-persistent Foundation phase. Before a durable or external
   strict v2 reader exists, evolution must either negotiate that additive field
   or bump the schema version; compatibility is not silently assumed.

## 14. Next Step

After the TypeScript gate, 25 offline permission tests, and the complete
MiniCode regression suite all pass, the single next step is Phase 9.2.5:
design the Provider Registry / Model Router boundary while consuming the
existing Identity + Permission + Budget + Trace execution policy. Any CLI
rollout of strict scopes should remain a separate, user-visible migration.
