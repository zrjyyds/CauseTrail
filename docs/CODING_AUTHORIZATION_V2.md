# Coding Authorization V2: offline execution contract

This is an implementation and reproducible offline test, not production Reviewer deployment approval. The protocol is `coding-authorization-v2`, with purpose `OFFLINE_TEST_ONLY`. No Trial V1 token or preparation-only scoped request grants Coding V2 permission.

## Reproduce without credentials

From the source root, with the existing Node v20.18.0 and installed local dependencies:

```powershell
node --import ./test/coding-v2-network-guard.mjs --import tsx --test test/execution-coding-v2-e2e.test.ts
```

The test generates an ephemeral Ed25519 key pair in memory, creates its own temporary workspace, changes `src/calculator.ts`, runs a real local Node test process, and passes the existing Checkpoint Validator before completing. It deletes only its owned temporary workspace after closing its handles. It needs neither model API keys nor production custody. `CODING_V2_OFFLINE_E2E_EVIDENCE=` in TAP contains public test-key/signature evidence, actual diff, process output/exit code, authorization counters, Runtime budget and validation receipts; TAP escapes backslashes, so reverse that diagnostic escaping before parsing the JSON.

Targeted contract, denial and E2E tests:

```powershell
node --import ./test/coding-v2-network-guard.mjs --import tsx --test --test-concurrency=2 test/execution-coding-v2.test.ts test/execution-coding-v2-e2e.test.ts
```

For regression selection and type checks, retain `docs/TESTING.md` as the existing source of instructions. Nothing installs or updates dependencies. The strict test preload denies TCP/TLS/HTTP/HTTPS/DNS/UDP and allows tsx's local named-pipe IPC. This JavaScript preload is not an OS network sandbox. Fixtures use in-memory model responses, not real Provider requests.

## Contract and trust boundary

`coding-authorization-v2.ts` validates strict data-only objects before canonicalization. Scope binds task/run IDs, canonical Plan digest/revision, fixed absolute workspace root and host-generated filesystem identity, exact case-sensitive relative files and baseline hashes, READ/WRITE access, exact tools, Node binary hash, immutable test-runner hash, offline preload/Node-options hashes, exact command tuple, timeout/output limits and budgets. Unknown fields, Windows unsafe names, ADS, absolute/traversal paths and case-folded duplicates are rejected.

Request digest is SHA-256 of canonical validated request fields excluding the digest itself. A fresh host nonce and host ID, creation time and expiry are included. Approval binds that digest plus task/plan/workspace/host/nonce, authorization UUID, trusted Reviewer key ID, decision/reason and validity interval. Signing bytes are UTF-8 `MINICODE_CODING_AUTHORIZATION_V2\n` followed by canonical validated payload JSON. Real Ed25519 signs and verifies those bytes. A public key supplied by an Executor is never a trust root.

The test Reviewer calls `signOfflineCodingV2`; the control plane calls `createOfflineCodingV2Host` (also exported from the existing `trusted-executor-host.ts`) and installs the selected public key. The Host creates the request and owns `authorize`, pinned descriptors, counters and evidence authority. The Executor receives only the existing Runtime's admitted tool definitions and untrusted tool inputs, never the signer, Host factory or approval capability. `authorize` is not an Executor tool.

The existing fixture follows Supervisor handoff -> Executor single-step bridge -> ControlledWorkflowCoordinator/Runtime tool registry -> V2 admission -> existing reviewed file change or controlled command tool -> existing evidence authority -> DeterministicEvidenceValidator/Checkpoint. Model messages alone are fixtures; filesystem mutation, subprocess exit/logs, budget accounting and validation are real.

## Enforcement at the actual tools

`createCodingWorkspaceTools` now requires a branded V2 admission; missing or fake admission fails closed. Every file/command invocation checks the live signature, trusted execution binding, exact arguments, expiry, remaining counters and execution lease before dispatch. Counts are consumed first. File descriptors recheck admission directly before reading/writing, and the existing command tool rechecks directly before subprocess dispatch. Any denial or failed/uncertain tool result closes the session. There is no fallback to a legacy tool on failure.

Only existing regular UTF-8 files may be read or modified. Paths are exact, normalized and case-sensitive even on Windows; ancestors, canonical paths, bigint file IDs and single-link status are checked. Windows also checks all ancestor attributes for any reparse-point tag through fixed, no-profile local PowerShell metadata inspection. No Windows account or ACL is changed. Descriptor writes do not reopen a substituted pathname. Create/delete/patch tools are not exposed. The negative tests exercise an actual junction and the Windows refusal to rename an ancestor while pinned handles are held; unsupported symlink creation is not silently treated as an exercised symlink attack.

The signed logical command is exactly the pinned Node executable plus one read-only runner path, cwd `.`. Actual dispatch is the deterministic `node --input-type=module --eval <pinned runner bytes>` over descriptor-derived approved file snapshots in `MINICODE_CODING_FILES`. The evidence records both the logical command and actual invocation/snapshot identities. No shell is used; arbitrary flags, alternative executables, cwd changes and command composition are denied. The runner is trusted reviewed code, not Executor-supplied code. The calculator fixture accepts a deliberately narrow TypeScript grammar, erases its exact numeric annotations and executes the resulting function for three real assertions; it is not a general TypeScript compiler or arbitrary project-test runner.

The evidence authority attaches an unforgeable-in-process ownership receipt and V2 request/authorization IDs. The existing Validator rechecks live admission, scope, trusted artifact ownership, exact diff and current bytes, command/runner identity, real exit/log hashes, budget bounds and final artifact/counter correspondence. Caller-provided `approved` booleans or exported JSON artifacts are not authority.

## Deliberate fail-closed limits

- Repairs are zero. A failed write/test or denied retry requires a new Reviewer request/approval; scope and budget cannot expand automatically.
- Restart/resume is unsupported. Fresh random process/host identity rejects old tokens by default, including in the child-process replay test. There is no caller-controlled epoch or restoration API; no durable production replay-store claim is made.
- Host setup may inspect baseline bytes as trusted control-plane work before approval. Protected Executor reads require authorization.
- The V2 Host accepts only a fresh temporary test workspace. Production custody, Windows Reviewer service identity, cross-user process isolation and production deployment are not implemented or proven here.
- This is not a sandbox for arbitrary hostile JavaScript, administrators, compromised Host code, or adversarial hard-link creation. Trusted Host configuration, Node/preload/runner and raw OS capabilities must remain unavailable to the data-only Executor. Trusted code can always call raw filesystem APIs; the grant does not authorize doing so.
- Writes are bounded descriptor writes with fsync, not a multi-file atomic transaction. Partial/uncertain failure closes execution; it is not silently rolled back or retried. Inspect evidence and obtain new review after recovery.
- `createLegacyCodingEvidenceTools` explicitly preserves historical evidence-only trial fixtures. It is not V2 authorization and is never selected as fallback by the V2 Host. Existing non-Coding execution boundaries remain unchanged.

Formal implementation evidence and test outcomes belong in a new report under `D:\MiniCode\minicode-reproduction\outputs`, not in historical frozen reports or knowledge-base notes. Independent acceptance is still required.
