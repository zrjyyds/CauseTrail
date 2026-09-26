# PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_REPORT

Date: 2026-09-27 (Asia/Shanghai)

Current Status: `COMPLETED_AND_FROZEN`

Gate: `PHASE9.3.4_FROZEN_READY_FOR_MANAGED_REAL_TOOL_CALLING`

Latest result: the accessible-selector resume in section E passed; section F
records the phase freeze. Sections A-E retain the validation attempt history.

## Baseline and Durable State

- HEAD: `d8e0ca05b9d4b9368d4b143c9e89c985f2d88886`.
- Branch: `study/phase-8-real-agent-e2e`.
- Existing modifications preserved: `docs/PROJECT_EVOLUTION_LOG.md`, this
  report, its TASK_STATE, and `test/multi-provider-offline-composition.test.ts`.
- Phase 9.3.4.1 Multi Provider Offline Composition: `PASS`.
- This report and its state in `source/docs` are the versioned evidence pair.
  The existing external TASK_STATE in `outputs/codex-task-state` receives the
  exact Freeze HEAD after commit; its early snapshot is retained as history.
  The older external report remains historical. No duplicate report is created.

## A. Provider A - DeepSeek Official API

- Real managed E2E: `PASS`, retained from frozen Phase 9.3.3.
- Model: `deepseek-flash`.
- Endpoint: `POST https://api.deepseek.com/chat/completions`.
- Provider resolution, physical model identity, RuntimeInvocationIdentity,
  Trace and Budget: `PASS`.
- Budget: `COMMITTED`, `ACTUAL`.
- Usage: `ACTUAL_PROVIDER_USAGE`, input 37 / output 18 / total 55.
- Exact response: `MINICODE_OK`.
- No Provider A request was repeated during this resume.

Evidence: existing
`outputs/phase-9.3-real-provider-runtime/PHASE9.3.3_SINGLE_PROVIDER_INTEGRATION_REPORT.md`
and its freeze section in `PHASE9.3_HANDOFF.md`.

## B. OpenAI Official Attempt - Preserved History

- Provider: OpenAI Official API.
- Result: `BLOCKED_EXTERNAL_ENVIRONMENT`.
- Exact blocker: `OPENAI_NETWORK_CONNECT_TIMEOUT`.
- Classification: `NETWORK` / connection timeout before an HTTP response.
- Model: `gpt-4.1-mini`.
- Endpoint: `POST https://api.openai.com/v1/chat/completions`.
- Credential status at that attempt: `PRESENT`.
- One managed request used `stream=false`, `tools=[]`, `max_retries=0` and
  prompt `Return exactly: MINICODE_OPENAI_OK`.

The previous request reached the generic managed Provider path. DNS resolved,
but connection establishment to `api.openai.com:443` timed out; the previous
direct control probe reproduced the timeout. No HTTP response, successful model
output, or provider usage was available. Trace closed with a failed response;
the frozen ambiguous-failure rule committed the reservation as `ESTIMATED`.

This remains an external access blocker. It is not evidence of template,
Runtime, authentication, or routing failure. Neither the OpenAI request nor its
control probe was repeated in this resume.

## C. Replacement Provider B - Volcengine Ark First Attempt (Historical)

### Configuration and Credential Boundary

| Field | Value |
| --- | --- |
| Provider name | Volcengine Ark Official API / Volcano Engine / 火山方舟 |
| `provider_id` | `volcengine-ark` |
| Binding | Existing `OpenAICompatibleProvider` |
| `base_url` | `https://ark.cn-beijing.volces.com/api/v3` |
| `chat_completions_path` | `/chat/completions` |
| Endpoint | `POST https://ark.cn-beijing.volces.com/api/v3/chat/completions` |
| Configured model | `deepseek-v4-pro-260425` |
| Model version metadata | `260425` (configured revision suffix) |
| Credential status | `PRESENT` |
| Credential reference | `env:MINICODE_SECOND_PROVIDER_API_KEY` |
| Stream | `false` |
| Tools | `[]` |
| Retries / fallback / discovery | `0` / none / none |
| Answer token limit / timeout | `64` / `60000 ms` |

The service endpoint is independent of DeepSeek Official API. The configured
model belongs to the DeepSeek family; this is a service portability test, not
evidence of independent model architecture.

Presence-only preflight returned:

```text
SECOND_PROVIDER_BASE_URL_PRESENT=YES
SECOND_PROVIDER_CREDENTIAL_PRESENT=YES
SECOND_PROVIDER_MODEL_PRESENT=YES
```

The optional path environment variable was absent. The documented path was set
in the run's ProviderConfigurationRegistry entry. Configuration contains a
credential reference only; the existing environment resolver reads the named
variable in memory.

### Official API Evidence

Official sources, checked on 2026-09-27 (Asia/Shanghai):

1. Base URL and token authentication:
   https://docs.volcengine.com/docs/ark/base-url-and-authentication?lang=en
2. Chat request, non-stream response, usage, and default stream behavior:
   https://docs.volcengine.com/docs/ark/chat-api?lang=zh&redirect=1
3. Official model/capability list, including the configured model ID:
   https://docs.volcengine.com/docs/ark/model-list?lang=zh
4. Model thinking defaults:
   https://docs.volcengine.com/docs/ark/deep-thinking?lang=zh
5. Official OpenAI protocol compatibility/migration reference:
   https://docs.volcengine.com/docs/82379/1355331
6. Error-code definition:
   https://docs.volcengine.com/docs/ark/error-codes?lang=en

| Contract item | Finding |
| --- | --- |
| A. Base URL | Official Beijing data-plane base ends in `/api/v3` |
| B. Path | Append `/chat/completions`; do not append `/v1/chat/completions` |
| C. Authentication | HTTP bearer token from the referenced environment credential |
| D. Model | `deepseek-v4-pro-260425` appears in official documentation; current account access is not proven |
| E. Messages | JSON array containing role/content messages |
| F. Non-stream response | `choices[].message.content`, `finish_reason`, model metadata |
| G. Usage | `prompt_tokens`, `completion_tokens`, `total_tokens` |
| H. Compatibility | Documented OpenAI Chat Completions wire protocol for this text request |

Protocol review: `PASS`. Account/model availability: `FAILED_AT_REAL_REQUEST`.
The unchanged adapter omits the `stream` field for its non-stream branch; the
official default is false. No request-body transformation was added.

Chat is the only capability enabled for validation. Stream/tool/vision flags
are disabled in this run's metadata; optional reasoning/JSON/structured-output
flags are omitted and context limit is unknown (`null`). These conservative
flags do not claim that the service lacks other capabilities. Official docs
describe thinking enabled by default for this model; no reasoning parameter,
reasoning experiment, real tool calling, or real streaming was performed.

### Offline Configuration Validation

`SECOND_PROVIDER_CONFIG_VALIDATION=PASS`

The temporary harness used the existing registries, router, generic Provider,
legacy Provider, protocol adapter, Runtime, Trace, and Budget with fake fetch.
It checked independent provider/model IDs, configuration-derived base/path,
reference-derived credential, capability parsing, successful registration,
exact route resolution, unknown-provider/model fail-closed behavior, and the
single-request shape. No DeepSeek binding was registered or reused for B.

Offline usage was explicitly marked `SIMULATED_OFFLINE_USAGE`. Real execution
required the same safe configuration hash and an exclusive dispatch guard.

### One Real Managed Request

```text
AgentRuntime
 -> ExplicitModelRouter
 -> ProviderRegistry
 -> OpenAICompatibleProvider
 -> LegacyModelAdapterProvider
 -> existing OpenAIChatCompletionsRealAdapter
 -> Volcengine Ark Official API
```

- Time: `2026-09-26T18:18:41.662Z` / `2026-09-27 02:18:41.662 +08:00`.
- Real request count: `1`; latency to managed failure: `357 ms`.
- Prompt: `Return exactly:\n\nMINICODE_PROVIDER_B_OK`.
- Only that user message, configured model, empty tools, and token limit were
  sent. No project source, private files, runtime identifiers, or credential
  appeared in the prompt/body.
- The transport observer checked the existing adapter's arguments and delegated
  its single HTTP request unchanged, with redirects rejected. This was not a
  direct-request substitute for the managed path.
- Result: `FAIL`; HTTP status: `404`.
- Provider error code: `InvalidEndpointOrModel.NotFound`.
- Provider message: model or endpoint does not exist, or the caller cannot
  access it. These alternatives cannot be distinguished from this response.
- Harness failure classification: `INVALID_MODEL`.
- Existing generic error mapping: `InvalidRequestError` /
  `INVALID_REQUEST_ERROR` (HTTP 4xx taxonomy).
- Exact blocker: `PROVIDER_B_HTTP_404_INVALID_ENDPOINT_OR_MODEL_NOT_FOUND`.
- No retry, alternative model, discovery, or connectivity probe followed.

### Identity, Trace, Budget, Usage

| Assertion | Evidence / result |
| --- | --- |
| Provider resolution | `PASS`: exact `volcengine-ark` registration selected |
| Physical binding | `PASS`: routed model equals Provider, legacy factory, adapter configuration and HTTP request model |
| Server-returned model identity | `NOT_VERIFIED`: error response contains no successful model result |
| RuntimeInvocationIdentity | `PASS`: all four fields agree at Runtime, generic/legacy boundaries, adapter factory, and model Trace events |
| Response normalization | `NOT_REACHED` for successful model content; HTTP error normalized to existing typed error |
| Trace completeness | `PASS` for failure closure: `MODEL_REQUESTED(STARTED)` then `MODEL_RESPONDED(FAILED)` |
| Trace successful-response gate | `FAIL`: no successful model response |
| Budget lifecycle | `PASS` for frozen failure rule: `RESERVED` observed before HTTP, then `COMMITTED`, `ESTIMATED` |
| Usage source | `UNKNOWN`; no actual provider token usage returned |
| Exact output | `NOT_REACHED`; `MINICODE_PROVIDER_B_OK` was not returned |

RuntimeInvocationIdentity:

```text
task_id=task-phase9342-provider-b
run_id=run-phase9342-provider-b-real
session_id=session-phase9342-provider-b-real
agent_id=agent-phase9342-provider-b
```

Both model Trace events contain:
`provider_id=volcengine-ark`, `model_id=deepseek-v4-pro-260425`,
`model_version=260425`. Invocation identity remains internal to Runtime.

The unchanged conservative failure rule committed estimated input 13 / output
4096 / provider attempts 1. These are reservation estimates, not provider usage,
generated tokens, billing, or proof of model execution. No actual usage was
invented and no success settlement is claimed.

### Security and Evidence

Credential-value/encoded-value and real authentication-header leakage matches:
`0`. Scan scope: current repository files including source/tests, Git diff and
index diff, phase reports/states, existing handoff, current task Trace and TEMP
logs. Configuration and every emitted evidence artifact also passed in-memory
secret checks. Request headers and raw response bodies were never persisted.

Small, sanitized execution evidence remains outside the repository under
`%TEMP%/minicode-phase9342-generic-resume`:
`offline-result.json`, `real-result.json`, `real-trace.json`,
`real-budget.json`, `real-dispatch.json`, and `security-verification.json`.
The temporary harness and logs are outside Git. No dependency was introduced.

## D. Portability Conclusion - First Attempt (Historical)

| Comparison | Provider A: DeepSeek | Provider B: Volcengine Ark |
| --- | --- | --- |
| Real managed E2E | `PASS` | `FAIL`, model/endpoint unavailable or inaccessible |
| Runtime implementation | Frozen implementation | Same, unchanged |
| Generic Provider / protocol implementation | Existing generic path | Same, unchanged |
| Binding differences | A URL, path, credential ref, model and capability metadata | B URL, path, credential ref, model and capability metadata |
| Invocation identity structure | Four Runtime identity fields | Same four fields, consistent on failed request |
| Trace structure | Request then successful response | Same schema, request then failed response |
| Budget lifecycle | Reserved then committed, actual | Reserved then committed, estimated failure settlement |
| ProviderUsage normalization | Actual provider usage through existing path | Same implementation available; successful B usage not observed |

```text
RUNTIME_CODE_CHANGE_FOR_PROVIDER_B=NO
GENERIC_PROVIDER_CODE_CHANGE_FOR_PROVIDER_B=NO
CONFIG_ONLY_PORTABILITY=NO
```

Runtime code changes required: `NO` for this binding and dispatch.
Generic Provider changes required: `NO` for this binding and dispatch.
Configuration-only portability: `NO` as a completed real-E2E conclusion; it
remains unproven until B returns a successful managed result. No portability
bug or protocol incompatibility was established by the 404 response.

## First Attempt Regression and Gate (Historical)

This resume made no `src/` or `test/` change. The before/after hashes of all 216
source/test files agree, including the pre-existing offline composition test.
Per the regression rule, no full suite was rerun. Reused latest baseline:
check PASS, lint PASS, 88 suites / 614 tests / 614 pass / 0 fail.

`git diff --check`: PASS. HEAD and branch unchanged. No staging or commit.
No successful cross-provider entry was added to the handoff/evolution history;
the existing OpenAI evolution entry only had its external-blocker label clarified.
D025 was preserved; no new long-term decision was introduced.

Current Status: `BLOCKED`.
Gate: `PHASE9.3.4.2_BLOCKED_INVALID_MODEL`.
`PHASE9.3.4.2_PASS_READY_FOR_FREEZE` has not been reached.

Last safe state: official protocol and offline generic binding verified;
one real request failed with the exact model-access blocker; existing Runtime
and Provider implementations remain unchanged.

Next Exact Action: `CONFIGURE_ACCESSIBLE_PROVIDER_B_MODEL_AND_RESUME`.

In the configured Provider's console, resolve an available model/endpoint and
its access for the current credential; set `MINICODE_SECOND_PROVIDER_MODEL` to
that verified ID. A future resume must verify its official metadata before one
new separately recorded request. Do not rerun this attempt's dispatch guard.
Native Provider validation, real Tool Calling, real Streaming, and
SupervisorExecutor remain deferred.

## E. Volcengine Ark Accessible Model/Endpoint Retry

Resume: `PHASE9.3.4.2_PROVIDER_B_ACCESSIBLE_MODEL_RESUME`.

### Configuration and No Code Change Gate

| Field | Value |
| --- | --- |
| Provider | Volcengine Ark Official API / 火山引擎方舟 |
| Provider ID | `volcengine-ark` |
| Credential status | `PRESENT`; environment reference only |
| Selector type | `MODEL_ID` |
| Configured model/endpoint identity | `deepseek-v4-1-flash-260910` |
| Runtime model-version metadata | `unspecified` |
| Base URL | `https://ark.cn-beijing.volces.com` |
| Configured path | `/api/v3/chat/completions` |
| Official endpoint | `POST https://ark.cn-beijing.volces.com/api/v3/chat/completions` |
| Authentication | Bearer API Key, resolved in memory |
| Stream / tools | `false` / `[]` |
| Retry / fallback / discovery | `0` / none / none |
| Answer token limit / timeout | `64` / `60000 ms` |

Presence-only model preflight: `SECOND_PROVIDER_MODEL_PRESENT=YES`.
The selector is the current environment value; access was established by the
real response, not inferred from its format. `unspecified` is an explicit
configuration metadata marker, not an inferred or server-certified revision.
The base/path pair resolves to the same official endpoint as the first attempt.
The previously reviewed Ark contract was retained. The unchanged non-stream
adapter omits the wire `stream` field, whose documented default is false.

The temporary, one-provider configuration check passed with fake fetch and
`SIMULATED_OFFLINE_USAGE`. This did not rerun the multi-provider offline
composition, DeepSeek validation, OpenAI experiment, or architecture audit.
The exact configuration hash was required by the real dispatch gate:
`20ff4ad8319f00247cfdcf4a937daea2f9d8780666f790ce44b93ac4a59ab6b4`.
All 216 source/test files matched the resume baseline before dispatch and
after execution. Only temporary validation configuration/observations and
durable documentation were changed; no production implementation was edited.

### One Real Managed E2E Request

```text
AgentRuntime
 -> ExplicitModelRouter
 -> ProviderRegistry
 -> OpenAICompatibleProvider
 -> LegacyModelAdapterProvider
 -> existing OpenAIChatCompletionsRealAdapter
 -> Volcengine Ark Official API
```

- Managed start: `2026-09-26T19:04:04.478Z`, or
  `2026-09-27 03:04:04.478 +08:00`.
- HTTP dispatch: `2026-09-26T19:04:04.598Z`.
- Real request count this resume: `1`; latency: `1424 ms`.
- Real E2E: `PASS`; HTTP status: `200`; finish reason: `stop`.
- Prompt: `Return exactly:\n\nMINICODE_PROVIDER_B_OK`.
- Raw response content and normalized content both exactly matched
  `MINICODE_PROVIDER_B_OK`.
- Provider error: none. No retry, fallback, model substitution, follow-up
  request, tool call, streaming request, or additional turn was executed.
- A separate exclusive dispatch guard was consumed. The first attempt's
  artifacts and consumed guard were preserved.

### Identity, Trace, Budget and Usage

| Assertion | Evidence / result |
| --- | --- |
| Provider resolution | `PASS`: exact `volcengine-ark` registration |
| Physical selector binding | `PASS`: Router, generic Provider, legacy Provider, adapter configuration and wire agree |
| Server physical model identity | `PASS`: `deepseek-v4-1-flash-260910`, exactly equal to configured model |
| RuntimeInvocationIdentity | `PASS`: all four fields agree through Runtime, generic/legacy boundaries, adapter factory and Trace |
| Response normalization | `PASS`: exact content, empty tool calls, finish reason and actual usage propagated |
| Trace | `PASS`: `MODEL_REQUESTED(STARTED)` -> `MODEL_RESPONDED(SUCCEEDED)` |
| Budget | `PASS`: reservation observed as `RESERVED` before HTTP -> `COMMITTED`, `ACTUAL` |
| Provider attempts / tool calls | `1` / `0` |
| Usage source | `ACTUAL_PROVIDER_USAGE` |
| Actual input / output / total tokens | `41` / `27` / `68` |

RuntimeInvocationIdentity:

```text
task_id=task-phase9342-provider-b-accessible
run_id=run-phase9342-provider-b-accessible-real
session_id=session-phase9342-provider-b-accessible-real
agent_id=agent-phase9342-provider-b
```

Both model Trace events carry
`volcengine-ark/deepseek-v4-1-flash-260910@unspecified` and the identity above.
The response usage fields `prompt_tokens`, `completion_tokens`, `total_tokens`
match the existing normalized usage (`source=openai-chat-completions`). The
ledger committed actual input 41 / output 27 / provider attempts 1. The initial
13 / 4096 reservation estimate was replaced by actual token usage; neither
reservation estimates nor the ledger's cost placeholder are asserted as billing.

### Cross-Provider Portability

| Validation | Provider A: DeepSeek Official | Provider B: Volcengine Ark |
| --- | --- | --- |
| Real managed E2E | `PASS`, retained frozen evidence | `PASS`, this resume |
| Model | `deepseek-flash` | `deepseek-v4-1-flash-260910` |
| AgentRuntime / Router / ProviderRegistry | Existing managed chain | Same implementations |
| OpenAICompatibleProvider / legacy / real adapter | Existing generic chain | Same implementations |
| Identity / Trace / Budget governance | `PASS` | `PASS` |
| Budget settlement | `COMMITTED`, `ACTUAL` | `COMMITTED`, `ACTUAL` |
| Usage: input / output / total | `37` / `18` / `55` | `41` / `27` / `68` |

```text
RUNTIME_CODE_CHANGE_FOR_PROVIDER_B=NO
GENERIC_PROVIDER_CODE_CHANGE_FOR_PROVIDER_B=NO
CONFIG_ONLY_PORTABILITY=YES
```

This establishes portability across two independent provider services using
configuration-only binding. Both selected models are from the DeepSeek family;
independent model architecture is not a claim of this gate.

### Security, Regression and Final Gate

`SECRET_LEAKAGE_MATCHES=0`.
Credential-value/encoded-value and actual authentication-header scanning covers
source/tests, Git unstaged/staged diffs, reports, TASK_STATE, Handoff, Trace,
Budget and temporary execution artifacts/logs. Raw headers and raw response
bodies were never persisted. Only allowlisted response metadata was retained.

Sanitized evidence remains outside Git under
`%TEMP%/minicode-phase9342-accessible-model-resume`: `real-result.json`,
`real-trace.json`, `real-budget.json`, `real-dispatch.json`,
`offline-result.json`, `src-test-before.json`, `baseline.json`, and
`security-verification.json`. The guard prevents repeating this request.

Source/test files unchanged: `216/216`. No full test run was repeated.
Reused baseline: check `PASS`, lint `PASS`, 88 suites / 614 tests / 614 pass /
0 fail. `git diff --check`: `PASS`; HEAD, branch and staging state unchanged.
The pre-existing working tree modifications remain preserved. No `git add`
or `git commit` was executed. Handoff was updated only after Provider B passed.

Current Status: `READY_FOR_FREEZE`.
Gate: `PHASE9.3.4.2_PASS_READY_FOR_FREEZE`.

Last Successful Action: Universal OpenAI-compatible Provider path validated
against a second independent real provider service, Volcengine Ark, using
configuration-only provider/model binding.

Next Exact Action: `PHASE9.3.4_FREEZE_COMMIT`.

Native Provider, real Tool Calling, real Streaming and SupervisorExecutor remain
deferred. No freeze commit or Multi-Agent work was started.

## F. Phase 9.3.4 Freeze

Status: `COMPLETED_AND_FROZEN`.
Starting HEAD: `d8e0ca05b9d4b9368d4b143c9e89c985f2d88886`.
Commit: `test(runtime): freeze multi-provider validation`.

Freeze HEAD reference: the commit containing this finalized report/state.
Its exact SHA and post-commit verification are recorded in the existing external
`outputs/codex-task-state/PHASE9.3.4.2_SECOND_PROVIDER_REAL_E2E_STATE.md`
and `outputs/phase-9.3-real-provider-runtime/PHASE9.3_HANDOFF.md`.
Post-commit metadata remains outside Git so this is one commit with a clean
repository, without a self-referential commit hash or a second metadata commit.

- Phase 9.3.4.0 audit: `PASS`; P0: `NONE`. ProviderRegistry, Configuration,
  ExplicitModelRouter and Trace passed; Budget:
  `PASS_WITH_LOGICAL_PARTIAL_BOUNDARY`.
- Phase 9.3.4.1 two-provider offline composition: `PASS`. Routing, identity,
  Trace, Budget and failure isolation passed for `deepseek-offline` and
  `openai-offline`: A succeeds -> B typed dispatch failure -> A succeeds again.
- Phase 9.3.4.2 real services: DeepSeek Official API `PASS`; Volcengine Ark
  `PASS`. Sections A, B, C and E preserve successful requests, the OpenAI
  network timeout and the initial Ark invalid-model failure.

The same generic OpenAI-compatible provider path was successfully
validated against two independent real provider services through
the managed Runtime path.

```text
RUNTIME_CODE_CHANGE_FOR_PROVIDER_B=NO
GENERIC_PROVIDER_CODE_CHANGE_FOR_PROVIDER_B=NO
CONFIG_ONLY_PORTABILITY=YES
```

The evidence is limited to these two independent real OpenAI-compatible
provider services and configured models. Budget accounting remains
provider-independent. Physical provider retry observability remains
`LOGICAL_PARTIAL`; exact monetary cost, pricing/cost engine and exact billing
reconciliation remain `DEFERRED`.

Freeze review matched all 216 source/test hashes against both preserved
post-regression / E2E baseline manifests. No source or test content changed.
Reused regression: check `PASS`, lint `PASS`, 88 suites / 614 tests / 614 pass /
0 fail; no full suite or real API request was repeated. Secret leakage: `0`.
Only the existing offline composition test, this report/state, and
`docs/PROJECT_EVOLUTION_LOG.md` belong to the freeze commit. D025 is unchanged;
this is an empirical milestone, without a new Decision ID.

Gate: `PHASE9.3.4_FROZEN_READY_FOR_MANAGED_REAL_TOOL_CALLING`.
Next Exact Action: `PHASE9.3.5_MANAGED_REAL_TOOL_CALLING_E2E`.

The next phase will validate allowed tool visibility, model tool calls,
ScopedToolRegistry execution, tool results and model continuation under the
same Identity / Trace / Budget governance. It was not started during freeze.
Native protocol Provider validation, real streaming, exact physical retry
accounting, pricing/cost and SupervisorExecutor remain deferred.
