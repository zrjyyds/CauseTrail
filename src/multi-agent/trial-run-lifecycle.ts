import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { isTrialBudgetPause, type TrialTokenBudget, type BudgetResumePoint, type BudgetExtensionRequest, type BudgetOperation } from './trial-token-budget.js'
import { candidateContentSha, trialWriteSteps, type TrialTask } from './real-model-coding-trial-v1.js'

export async function readTrialResumePoint(task: TrialTask, runtimeDigest: string, progress: Pick<BudgetResumePoint, 'attemptId' | 'stage' | 'candidateSha256' | 'checkpoint' | 'validatorSourceSha256'>): Promise<BudgetResumePoint> {
  const root = path.dirname(task.runnerPath), stat = await lstat(root)
  if (stat.isSymbolicLink() || await realpath(root) !== root) throw new Error('TRIAL_TOKEN_WORKSPACE_REDIRECTED')
  const targets = task.manifest === undefined ? [task.sourcePath, task.runnerPath]
    : [...trialWriteSteps(task).map(file => path.join(root, file.path)), task.runnerPath]
  const contents = await Promise.all(targets.map(async file => {
    const before = await lstat(file)
    if (!before.isFile() || before.isSymbolicLink() || before.size > 131072 || await realpath(file) !== file) throw new Error('TRIAL_TOKEN_RESUME_FILE_REJECTED')
    const bytes = await readFile(file), after = await lstat(file)
    if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || bytes.length !== before.size) throw new Error('TRIAL_TOKEN_RESUME_FILE_CHANGED')
    return bytes
  }))
  const files = contents.map(bytes => createHash('sha256').update(bytes).digest('hex'))
  if (files.at(-1) !== task.runnerSha256) throw new Error('TRIAL_TOKEN_RUNNER_CHANGED')
  const sourceSha256 = task.manifest === undefined ? files[0] : candidateContentSha('', Object.fromEntries(
    trialWriteSteps(task).map((file, i) => [file.path, contents[i].toString('utf8')])))
  return { ...progress, sourceSha256, runtimeDigest, workspaceDigest: sha256Canonical({ root, dev: stat.dev, ino: stat.ino, files }) }
}

/** Waiting has an absolute TTL even while active execution is stopped. */
export async function awaitBudgetApproval(budget: TrialTokenBudget, request: BudgetExtensionRequest,
  approve: (request: BudgetExtensionRequest, signal: AbortSignal) => Promise<unknown>, readPoint: () => Promise<BudgetResumePoint>) {
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const approval = await Promise.race([approve(request, abort.signal), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error('TRIAL_TOKEN_AUTHORIZATION_EXPIRED')) }, Math.min(2147483647, budget.absoluteRemainingMs()))
    })])
    budget.assertAuthorization(); budget.applyExtension(approval, await readPoint())
  } catch (error) {
    budget.assertAuthorization()
    if (error instanceof Error && error.message === 'TRIAL_TOKEN_HUMAN_EXTENSION_DENIED') { budget.denyByTrustedOperator(); throw error }
    if (budget.snapshot().status === 'PAUSED_AWAITING_HUMAN_APPROVAL') budget.block('TRIAL_TOKEN_APPROVAL_CHANNEL_CLOSED_OR_REJECTED')
    throw error
  } finally { clearTimeout(timer); abort.abort() }
}

export async function admitRunTime(budget: TrialTokenBudget, durationMs: number,
  extend?: (error: Extract<Error, Error> & { request: BudgetExtensionRequest }) => Promise<void>) {
  while (true) {
    try { budget.ensureTime(durationMs); return }
    catch (error) { if (!isTrialBudgetPause(error) || !extend) throw error; await extend(error) }
  }
}

export async function runHumanApproval<T>(budget: TrialTokenBudget | undefined, phase: string,
  action: (signal?: AbortSignal) => Promise<T>, absoluteExpiry?: string, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) throw new Error('TRIAL_APPROVAL_CANCELLED')
  if (!budget) return action(parentSignal)
  budget.beginHumanApproval(phase)
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectCancellation!: (error: Error) => void
  const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject })
  const cancel = () => { abort.abort(); rejectCancellation(new Error('TRIAL_APPROVAL_CANCELLED')) }
  parentSignal?.addEventListener('abort', cancel, { once: true })
  try {
    const timeout = Math.min(budget.absoluteRemainingMs(), absoluteExpiry ? Date.parse(absoluteExpiry) - Date.now() : Infinity, 2147483647)
    const result = await Promise.race([action(abort.signal), cancellation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error('TRIAL_TOKEN_APPROVAL_AUTHORIZATION_EXPIRED')) }, Math.max(1, timeout))
    })])
    budget.assertAuthorization()
    if (absoluteExpiry && Date.now() >= Date.parse(absoluteExpiry)) throw new Error('TRIAL_TOKEN_APPROVAL_AUTHORIZATION_EXPIRED')
    return result
  } finally { clearTimeout(timer); parentSignal?.removeEventListener('abort', cancel); abort.abort(); budget.endHumanApproval() }
}

/** Cancellation is a signal plus the existing Host cleanup, never proof of remote non-execution. */
export async function runBudgetOperation<T>(budget: TrialTokenBudget | undefined, options: { kind: BudgetOperation['kind']; name: string; attemptId: string;
  timeoutMs: number; execute: (signal?: AbortSignal) => Promise<T>; cancel?: () => Promise<void>;
  observeFailure?: (error: unknown) => void
  classify?: (value: T) => { ok: boolean; exitCode: number | null; timedOut?: boolean; code?: string; authorization?: BudgetOperation['trustedHostAuthorization']; result?: unknown } }): Promise<T> {
  if (!budget) return options.execute()
  const eventId = budget.beginOperation(options.kind, options.name, options.attemptId, options.timeoutMs)
  const abort = new AbortController(), timeoutMs = Math.min(options.timeoutMs, budget.remainingActiveMs(), budget.absoluteRemainingMs())
  const started = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined, timedOut = false, settlementAttempted = false
  try {
    budget.assertExecutionDeadline()
    const result = await Promise.race([options.execute(abort.signal), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { timedOut = true; abort.abort(); reject(new Error('TRIAL_' + options.kind + '_DEADLINE_EXCEEDED')) }, Math.max(1, timeoutMs))
    })])
    if (performance.now() - started >= timeoutMs) { timedOut = true; throw new Error('TRIAL_' + options.kind + '_DEADLINE_EXCEEDED') }
    budget.assertExecutionDeadline()
    const outcome = options.classify?.(result) ?? { ok: true, exitCode: null }
    settlementAttempted = true
    budget.endOperation(eventId, { status: outcome.timedOut ? 'TIMED_OUT' : outcome.ok ? 'SUCCEEDED' : 'FAILED', exitCode: outcome.exitCode,
      trustedHostAuthorization: outcome.authorization ?? 'NOT_APPLICABLE', result: outcome.result }, outcome.ok ? undefined : outcome.code ?? 'TRIAL_' + options.kind + '_REJECTED')
    return result
  } catch (error) {
    let firstFailure = error
    try { options.observeFailure?.(error) }
    catch (evidenceError) { firstFailure = new AggregateError([error, evidenceError], 'TRIAL_FAILURE_EVIDENCE_FAILED') }
    const code = error instanceof Error && /^[A-Z][A-Z0-9_:.-]{1,220}$/.test(error.message) ? error.message : 'TRIAL_' + options.kind + '_FAILED'
    // A failed durable write poisons the ledger. It must not hide the original failure
    // with a second settlement, or prevent cancellation and existing Host cleanup.
    if (!settlementAttempted) {
      try { budget.endOperation(eventId, { status: timedOut ? 'TIMED_OUT' : 'FAILED', exitCode: null,
        trustedHostAuthorization: options.kind === 'TOOL' ? 'PENDING' : 'NOT_APPLICABLE' }, code) } catch {}
    }
    try { budget.block(code) } catch {}
    abort.abort()
    if (options.cancel) {
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined
      try { await Promise.race([options.cancel(), new Promise<never>((_resolve, reject) => { cleanupTimer = setTimeout(() => reject(new Error('TRIAL_CLEANUP_TIMEOUT')), 10000) })]) }
      catch { try { budget.block('TRIAL_CLEANUP_NOT_VERIFIED') } catch {} }
      finally { clearTimeout(cleanupTimer) }
    }
    throw firstFailure
  } finally { clearTimeout(timer); abort.abort() }
}
