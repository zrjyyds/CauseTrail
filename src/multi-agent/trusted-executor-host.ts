import { randomUUID } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { isatty } from 'node:tty'
import { fileURLToPath } from 'node:url'
import { ReviewDecisionSchema, type ReviewDecision } from '../integration/supervisor-contract-v1/index.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createControlledExecutorTerminalRunner, EXECUTOR_TRIAL_POLICY as policy,
  type ControlledExecutorSummary } from './controlled-executor-runner.js'
import { createExecutorHttpClient, executorRoute, type ExecutorRoute } from './trusted-executor-http.js'
import type { CandidateHandoff, TrustedExecutionApprovalLookup } from './supervisor-handoff-bridge.js'
import type { LiveANodeTerminalIO } from './live-a-node-terminal.js'
export { createOfflineCodingV2Host } from './coding-v2-trusted-host.js'

type Approval = NonNullable<Awaited<ReturnType<TrustedExecutionApprovalLookup>>>
export type IndependentExecutorReview = Readonly<{
  /** Issuer-side digest includes the complete Candidate, Handoff and Grant binding. */
  candidateDigest: string; generation: string; value: Approval
}>
/** The trusted control owner must synchronously advance expiry, then read its
 * committed authoritative state without yielding. lookupCurrent is an admission
 * operation, not the authority's pure readCurrent inspection API.
 * Remote caches without synchronous invalidation are intentionally unsupported.
 * This interface grants no ability to sign/issue APPROVED records in the host. */
export type IndependentExecutorReviewSource = Readonly<{
  request: (candidate: CandidateHandoff, signal: AbortSignal) => Promise<string | undefined>
  lookupCurrent: (ref: string) => IndependentExecutorReview | undefined
  /** Pure inspection of committed state; never advances expiry or notifies. */
  readCurrent: (ref: string) => IndependentExecutorReview | undefined
  subscribeInvalidation: (invalidate: () => void) => () => void
}>
type HostEvent = 'SIGINT' | 'SIGTERM' | 'uncaughtExceptionMonitor'
type Signals = Readonly<{ on: (name: HostEvent, listener: () => void) => unknown;
  off: (name: HostEvent, listener: () => void) => unknown }>
type HostOptions = Readonly<{
  workspaceRoot: string; evidenceDirectory: string
  route?: ExecutorRoute; reviewSource?: IndependentExecutorReviewSource
}>
type OfflineOptions = HostOptions & Readonly<{
  terminalIO: LiveANodeTerminalIO; signals: Signals; readMockCredential: () => string | undefined
  mockFetch: typeof fetch; clock?: () => Date
}>
export type TrustedExecutorHostResult = Readonly<{
  status: 'COMPLETE' | 'BLOCKED' | 'EVIDENCE_FAILED'; code: string
  summary?: ControlledExecutorSummary; evidencePath?: string
}>
function requireHost(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code)
}
function inside(parent: string, child: string) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}
async function evidenceRoot(workspace: string, directory: string) {
  requireHost(path.isAbsolute(directory), 'EXECUTOR_HOST_EVIDENCE_DIRECTORY')
  const [root, target] = await Promise.all([realpath(workspace), realpath(directory)])
  requireHost(!inside(root, target) && (await stat(target)).isDirectory(), 'EXECUTOR_HOST_EVIDENCE_DIRECTORY')
  return target
}
/** Allowlist only: never serialize disclosure, license, request/response, tool data,
 * review text, exceptions, credentials or complete exported runtime evidence. */
function executorHostEvidence(summary: ControlledExecutorSummary, mode: 'OFFLINE' | 'LIVE', credentialReached: boolean) {
  return Object.freeze({ version: 1, mode, recordScope: 'EXECUTION_SETTLEMENT_SNAPSHOT', taskId: summary.taskId, runId: summary.runId,
    provider: policy.provider, model: policy.model, policy,
    status: summary.status, reason: summary.code.startsWith('EXECUTOR_') ? summary.code : 'EXECUTOR_STEP_REJECTED',
    consent: credentialReached ? 'CONSUMED' : 'CONSUMPTION_NOT_OBSERVED',
    review: credentialReached ? 'VALID_AT_CREDENTIAL_ADMISSION' : 'NOT_CONFIRMED',
    providerAttempts: summary.providerAttempts, observedPhysicalSends: summary.physicalSends, toolCalls: summary.toolCalls,
    toolResultVerified: summary.provenanceVerified, contentValidation: summary.contentValidation,
    traceLedgerConsistency: summary.provenanceVerified ? 'VERIFIED_BY_RUNNER' : 'NOT_PROVEN',
    grantBudgetStatus: summary.budget ? 'LEDGER_AVAILABLE' : 'NOT_ADMITTED',
    consumed: summary.budget?.consumed, reserved: summary.budget?.reserved,
    accountingExceeded: summary.budget?.accountingExceeded.length,
    reservationSettled: summary.budget ? Object.values(summary.budget.reserved).every(value => value === 0) : null,
    checkpointStatus: summary.checkpointStatus, checkpointApproved: false,
    supervisorApproval: 'NOT_PERFORMED', finalTaskApproved: false, remote: summary.remote,
    monetaryHardCap: 'NOT_ENFORCED', crossProcessExactlyOnce: 'NOT_GUARANTEED' })
}
async function writeEvidence(directory: string, data: ReturnType<typeof executorHostEvidence>) {
  const filename = path.join(directory, `executor-${randomUUID()}.json`)
  const file = await open(filename, 'wx', 0o600)
  try { await file.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8'); await file.sync() }
  finally { await file.close() }
  return filename
}
function assemble(options: HostOptions, dependencies: {
  mode: 'OFFLINE' | 'LIVE'; terminalIO: LiveANodeTerminalIO; signals: Signals
  readCredential: () => string | undefined; fetch: typeof fetch; dispose: () => void
  clock?: () => Date; activation: boolean
}) {
  // Capture host configuration once; callers cannot alter it while awaiting approval.
  const workspaceRoot = path.resolve(options.workspaceRoot), directory = options.evidenceDirectory
  const source = options.reviewSource && typeof options.reviewSource.lookupCurrent === 'function'
    && typeof options.reviewSource.readCurrent === 'function'
    && typeof options.reviewSource.request === 'function'
    && typeof options.reviewSource.subscribeInvalidation === 'function' ? Object.freeze({
    request: options.reviewSource.request.bind(options.reviewSource),
    lookupCurrent: options.reviewSource.lookupCurrent.bind(options.reviewSource),
    readCurrent: options.reviewSource.readCurrent.bind(options.reviewSource),
    subscribeInvalidation: options.reviewSource.subscribeInvalidation.bind(options.reviewSource),
  }) : undefined
  const allowed = ['workspaceRoot', 'evidenceDirectory', 'route', 'reviewSource',
    ...(dependencies.mode === 'LIVE' ? ['authorization'] : ['terminalIO', 'signals', 'readMockCredential', 'mockFetch', 'clock'])]
  const configurationValid = Object.keys(options).every(key => allowed.includes(key))
    && (dependencies.mode !== 'LIVE' || path.relative(fileURLToPath(new URL('../../', import.meta.url)), workspaceRoot) === '')
  let route: ExecutorRoute | undefined
  try { route = executorRoute(options.route) } catch { /* run returns a redacted denial. */ }
  let runner: ReturnType<typeof createControlledExecutorTerminalRunner> | undefined
  let execution: Promise<TrustedExecutorHostResult> | undefined, cancelled = false, credentialReached = false
  const abort = new AbortController()
  const cancel = () => { cancelled = true; abort.abort(); runner?.cancel(); dependencies.dispose() }
  const run = async (): Promise<TrustedExecutorHostResult> => {
    let offReview: (() => void) | undefined
    const installed: HostEvent[] = []
    try {
      requireHost(dependencies.activation && !cancelled, 'EXECUTOR_HOST_NOT_ACTIVATED')
      requireHost(configurationValid, 'EXECUTOR_HOST_CONFIGURATION_INVALID')
      requireHost(route, 'EXECUTOR_HOST_ROUTE_REQUIRED_OR_INVALID')
      requireHost(source, 'EXECUTOR_HOST_INDEPENDENT_REVIEW_REQUIRED')
      const outputDirectory = await evidenceRoot(workspaceRoot, directory)
      requireHost(!cancelled, 'EXECUTOR_HOST_CANCELLED')
      let expectedDigest: string | undefined
      const current = (record: IndependentExecutorReview | undefined) => {
        if (!record || !expectedDigest || record.candidateDigest !== expectedDigest || !record.generation) return undefined
        const decision = ReviewDecisionSchema.parse(record.value.decision) as ReviewDecision
        const value = Object.freeze({ decision: Object.freeze(decision), expiresAt: record.value.expiresAt })
        return Object.freeze({ generation: record.generation, value })
      }
      const prepareCurrent = (ref: string): void => {
        requireHost(current(source.lookupCurrent(ref)), 'EXECUTOR_HOST_APPROVAL_UNAVAILABLE')
      }
      const readCurrent = (ref: string) => current(source.readCurrent(ref))
      const reviews: TrustedExecutionApprovalLookup = Object.assign(async (ref: string) => {
        prepareCurrent(ref)
        return readCurrent(ref)?.value
      }, { prepareCurrent, readCurrent })
      runner = createControlledExecutorTerminalRunner({ workspaceRoot, reviews, terminalIO: dependencies.terminalIO,
        clock: dependencies.clock,
        requestReview: async candidate => {
          expectedDigest = sha256Canonical(candidate)
          const ref = await source.request(candidate, abort.signal)
          if (cancelled || abort.signal.aborted || !ref) return undefined
          prepareCurrent(ref)
          return cancelled || abort.signal.aborted ? undefined : ref
        },
        transport: { kind: dependencies.mode, fetch: dependencies.fetch, readCredential: () => {
          requireHost(!cancelled, 'EXECUTOR_HOST_CANCELLED')
          credentialReached = true
          const value = dependencies.readCredential()
          requireHost(typeof value === 'string' && /^[\x21-\x7e]{8,4096}$/.test(value), 'EXECUTOR_HOST_CREDENTIAL_INVALID')
          return value
        } } })
      // Subscription must be synchronous: any invalidation fails this trial closed.
      offReview = source.subscribeInvalidation(cancel)
      // Monitor observes fatal exceptions without suppressing Node's default exit.
      for (const signal of ['SIGINT', 'SIGTERM', 'uncaughtExceptionMonitor'] as const) {
        dependencies.signals.on(signal, cancel); installed.push(signal)
      }
      if (cancelled) runner.cancel()
      const summary = await runner.run()
      const cancelledAtSettlement = cancelled
      try {
        const evidencePath = await writeEvidence(outputDirectory, executorHostEvidence(summary, dependencies.mode, credentialReached))
        if (!cancelledAtSettlement && cancelled) return Object.freeze({ status: 'EVIDENCE_FAILED',
          code: 'EXECUTOR_HOST_AUTHORITY_CHANGED_DURING_EVIDENCE', summary: await runner.snapshot() })
        return Object.freeze({ status: 'COMPLETE', code: summary.code, summary, evidencePath })
      } catch {
        cancel()
        return Object.freeze({ status: 'EVIDENCE_FAILED', code: 'EXECUTOR_HOST_EVIDENCE_WRITE_FAILED', summary })
      }
    } catch {
      cancel()
      return Object.freeze({ status: 'BLOCKED', code: 'EXECUTOR_HOST_PRECONDITION_FAILED', summary: await runner?.snapshot() })
    } finally {
      for (const signal of installed) { try { dependencies.signals.off(signal, cancel) } catch { cancel() } }
      try { offReview?.() } catch { cancel() }
      abort.abort()
      dependencies.dispose()
    }
  }
  return Object.freeze({ run: () => execution ??= run(), cancel,
    snapshot: () => runner?.snapshot() })
}

/** Production entry for a trusted embedding owner, not a CLI approval shortcut.
 * Construction is inert; the private key is read only by the authorized Runner.
 * No issuer, route or explicit trial authorization => no native request. */
export function createTrustedExecutorHost(options: HostOptions & { authorization?: 'LIVE_EXPERIMENT_AUTHORIZED' }) {
  let client: ReturnType<typeof createExecutorHttpClient> | undefined
  let route: ExecutorRoute | undefined
  try { route = executorRoute(options.route) } catch { /* assembly rejects before any I/O */ }
  const fetchImpl: typeof fetch = (url, init) => {
    requireHost(route, 'EXECUTOR_HOST_ROUTE_REQUIRED_OR_INVALID')
    client ??= createExecutorHttpClient(route)
    return client.fetch(url, init)
  }
  return assemble(options, { mode: 'LIVE', activation: options.authorization === 'LIVE_EXPERIMENT_AUTHORIZED',
    terminalIO: { input: process.stdin, output: process.stdout, isatty }, signals: process,
    readCredential: () => process.env.EXECUTOR_TRIAL_PRIVATE, fetch: fetchImpl, dispose: () => client?.dispose() })
}

/** Explicit offline harness. No ambient terminal, signals, environment credential
 * or native client is installed; this API never claims real approval readiness. */
export function createOfflineTrustedExecutorHost(options: OfflineOptions) {
  return assemble(options, { mode: 'OFFLINE', activation: true, terminalIO: options.terminalIO,
    signals: options.signals, readCredential: options.readMockCredential, fetch: options.mockFetch,
    clock: options.clock, dispose() {} })
}
