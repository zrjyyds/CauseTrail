# PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_STATE

Date: 2026-09-27 (Asia/Shanghai)

## Current Status

`COMPLETED_AND_FROZEN`

Gate: `PHASE9.3.4_FROZEN`.

Final Gate: `PHASE9.3.4_FROZEN_READY_FOR_MANAGED_REAL_TOOL_CALLING`.

## Freeze HEAD

The commit containing this finalized state is the freeze commit:
`test(runtime): freeze multi-provider validation`.

Exact SHA and post-commit verification reference:
`../../outputs/codex-task-state/PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_STATE.md`.
The existing external Handoff also records the exact Freeze HEAD. Post-commit
writeback uses these external records to preserve one commit and a clean
repository; this versioned file does not attempt to contain its own commit SHA.

## Baseline

- HEAD: `d8e0ca05b9d4b9368d4b143c9e89c985f2d88886`
- Branch: `study/phase-8-real-agent-e2e`
- DeepSeek Official API real managed E2E: `PASS` (Phase 9.3.3).
- Multi Provider Offline Composition: `PASS` (Phase 9.3.4.1).
- Reuse check PASS, lint PASS, 88 suites / 614 tests / 614 pass / 0 fail.
- Existing Phase 9.3.4.1 and Phase 9.3.4.2 changes are included in this freeze;
  source and test content were not changed by the freeze workflow.

## OpenAI Official Attempt - Preserved History

- Provider: OpenAI Official API; model: `gpt-4.1-mini`.
- Endpoint: `https://api.openai.com/v1/chat/completions`.
- Result: `BLOCKED_EXTERNAL_ENVIRONMENT`.
- Exact blocker: `OPENAI_NETWORK_CONNECT_TIMEOUT`.
- Classification: `NETWORK` (connection timeout before an HTTP response).
- One previous managed request and its previous control probe timed out.
- Credential presence had passed. No authentication rejection was observed.
- Frozen ambiguous-failure settlement: `COMMITTED`, `ESTIMATED`.
- This is not a Provider template, Runtime, authentication, or routing failure.

## Volcengine Ark First Attempt - Preserved History

- Model: `deepseek-v4-pro-260425`; previous selector type: `MODEL_ID`.
- Request: `2026-09-26T18:18:41.662Z`; one request, latency `357 ms`.
- HTTP `404`; Provider code: `InvalidEndpointOrModel.NotFound`.
- Classification: `INVALID_MODEL`.
- Exact blocker: `PROVIDER_B_HTTP_404_INVALID_ENDPOINT_OR_MODEL_NOT_FOUND`.
- The model/endpoint did not exist or the account could not access it; that
  response did not distinguish those alternatives.
- Runtime identity, failure Trace closure and conservative Budget settlement
  passed. Budget: `COMMITTED`, `ESTIMATED`; provider usage: `UNKNOWN`.
- No Runtime, Provider architecture, routing or credential leakage failure
  was established. This attempt was not repeated.

## Provider B - Accessible Model/Endpoint Resume

- Provider: Volcengine Ark Official API (Volcano Engine / Huo Shan Fang Zhou).
- Provider ID: `volcengine-ark`.
- Base URL: `https://ark.cn-beijing.volces.com`.
- Configured Chat Completions path: `/api/v3/chat/completions`.
- Official endpoint: `POST https://ark.cn-beijing.volces.com/api/v3/chat/completions`.
- Selector type: `MODEL_ID`.
- Configured model: `deepseek-v4-1-flash-260910`.
- Model version metadata: `unspecified` (explicit unknown marker, no revision
  inferred from the selector).
- Credential: `PRESENT`; reference: `env:MINICODE_SECOND_PROVIDER_API_KEY`.
- Service is independent of DeepSeek Official API; model family is DeepSeek.
- `SECOND_PROVIDER_MODEL_PRESENT=YES`.
- `SECOND_PROVIDER_CONFIG_VALIDATION=PASS`; real requests this resume: `1`.
- Generic registration, exact routing, credential reference, configured URL/path,
  capabilities, no-fallback rejection, identity, Trace, and Budget passed offline.
- Offline usage and response are simulated and are not real E2E evidence.

## Official Protocol Evidence - Retained Contract

Official references retained from the completed contract review:

- https://docs.volcengine.com/docs/ark/base-url-and-authentication?lang=en
- https://docs.volcengine.com/docs/ark/chat-api?lang=zh&redirect=1
- https://docs.volcengine.com/docs/ark/model-list?lang=zh
- https://docs.volcengine.com/docs/ark/deep-thinking?lang=zh
- https://docs.volcengine.com/docs/82379/1355331
- https://docs.volcengine.com/docs/ark/error-codes?lang=en

The official endpoint, bearer authentication, role/content messages, non-stream
choices/message response and token usage fields match the existing adapter.
The current environment selector was sent unchanged; account access is proven
by HTTP 200, not guessed from its format. Stream defaults to false on the wire
when omitted by the existing non-stream adapter. Chat alone is enabled for
validation. No vendor parameter, reasoning experiment or provider workaround
was added. Tool calling and streaming remain untested.

## Real Managed Result - Accessible Selector

- Managed path: AgentRuntime -> ExplicitModelRouter -> ProviderRegistry ->
  OpenAICompatibleProvider -> LegacyModelAdapterProvider -> existing
  OpenAIChatCompletionsRealAdapter -> Volcengine Ark Official API.
- Managed start: `2026-09-26T19:04:04.478Z`
  (`2026-09-27 03:04:04.478 +08:00`).
- Request count: `1`; latency: `1424 ms`; no retry or follow-up probe.
- Real E2E: `PASS`.
- HTTP: `200`; Provider error: none; blocker: none.
- Prompt: `Return exactly:\n\nMINICODE_PROVIDER_B_OK`.
- Raw and normalized output: exactly `MINICODE_PROVIDER_B_OK`.
- Finish reason: `stop`; tools: `[]`; stream: `false`.
- Provider resolution: `PASS`.
- Router/Provider/legacy factory/adapter/wire physical model binding: `PASS`.
- Server physical model: `deepseek-v4-1-flash-260910`, equal to configuration.
- Server model identity and successful response normalization: `PASS`.
- RuntimeInvocationIdentity: `PASS` through internal dispatch and Trace.
- Trace: `MODEL_REQUESTED(STARTED)` -> `MODEL_RESPONDED(SUCCEEDED)`, with
  `volcengine-ark/deepseek-v4-1-flash-260910@unspecified`.
- Budget: `RESERVED` before dispatch -> `COMMITTED`, accounting quality `ACTUAL`.
- Usage source: `ACTUAL_PROVIDER_USAGE`; input `41` / output `27` / total `68`.
- Wire usage, normalized usage and ledger consumption agree; attempts: `1`.
- `SECRET_LEAKAGE_MATCHES=0` for credential/encoded values and actual
  authentication headers across source/tests, diffs, Trace, logs and documents.

RuntimeInvocationIdentity:

```text
task_id=task-phase9342-provider-b-accessible
run_id=run-phase9342-provider-b-accessible-real
session_id=session-phase9342-provider-b-accessible-real
agent_id=agent-phase9342-provider-b
```

## Last Successful Action

The same generic OpenAI-compatible provider path was successfully
validated against two independent real provider services through
the managed Runtime path.

## Last Safe State

One separately recorded real request passed through the unchanged managed
chain. All 216 source/test files match both preserved post-regression / E2E
baseline manifests, including the existing offline composition test. The freeze
adds only the reviewed test and documentation to Git; no source/test content,
dependency or production behavior changed. No full tests were rerun. Reused regression:
check PASS, lint PASS, 88 suites / 614 tests / 614 pass / 0 fail.

Provider A DeepSeek: `PASS` (retained frozen evidence).
Provider B Volcengine Ark: `PASS`.
Multi Provider Offline Composition: `PASS` (retained prior evidence).
Cross-provider Real Portability: `PASS` through the same AgentRuntime, Router,
ProviderRegistry, OpenAICompatibleProvider, Budget, Trace and Identity chain.
`RUNTIME_CODE_CHANGE_FOR_PROVIDER_B=NO`.
`GENERIC_PROVIDER_CODE_CHANGE_FOR_PROVIDER_B=NO`.
`CONFIG_ONLY_PORTABILITY=YES`.
`PHASE9.3.4.2_PASS_READY_FOR_FREEZE` was satisfied before this freeze.

Budget accounting remains provider-independent. Physical provider retry
observability remains `LOGICAL_PARTIAL`; exact monetary cost, pricing/cost and
exact billing reconciliation remain `DEFERRED`. The portability evidence covers
the two validated services and configured models, not all compatible providers.
The architecture audit found no P0. D025 remains unchanged; this validation is
an empirical milestone, without a new long-term Decision ID.

## Next Exact Action

`PHASE9.3.5_MANAGED_REAL_TOOL_CALLING_E2E`

Stop after the freeze and external metadata writeback. The next phase is not
started here. Do not repeat the completed real request, add providers, perform
real Tool Calling / Streaming, or start SupervisorExecutor / Multi-Agent work.

The next phase will validate model tool calls, allowed tool visibility,
ScopedToolRegistry execution, tool results and model continuation with complete
Identity / Trace / Budget governance. Native protocol Provider validation,
real streaming, exact physical retry accounting and pricing/cost remain deferred.

The temporary harness is outside Git under
`%TEMP%/minicode-phase9342-accessible-model-resume`. The passing configuration
hash and exclusive dispatch guard were checked; the guard is now consumed.
It allowed one provider, one configured selector, one request, no retry,
no fallback and no discovery. The original failed attempt and its guard remain
in `%TEMP%/minicode-phase9342-generic-resume` as historical evidence.
The only prompt is `Return exactly:\n\nMINICODE_PROVIDER_B_OK`.
Credential values and request headers are never persisted.

Evidence: `offline-result.json`, `real-result.json`, `real-trace.json`,
`real-budget.json`, `real-dispatch.json`, `security-verification.json` in that
TEMP directory. No real tool calling, streaming, native Provider, Supervisor,
or Multi-Agent work was performed. Handoff success was recorded only after
Provider B passed; its final freeze entry is written after the freeze commit.

## Canonical Durable Files

This state and its report in `source/docs` are the versioned experiment and
freeze evidence. The existing final TASK_STATE at
`outputs/codex-task-state/PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_STATE.md` is updated
after commit with the exact Freeze HEAD and next action; its original early
snapshot remains historical. The existing external Handoff is updated likewise.
No duplicate report or new TASK_STATE path is created. Preserve the OpenAI
timeout and first Ark invalid-model evidence when resuming the next phase.
