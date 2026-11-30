import { createInterface } from 'node:readline/promises'
import { realpath, readFile } from 'node:fs/promises'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { CONFIRMED_TRIAL_PROVIDERS } from './trial-provider-endpoints.js'
import { TRIAL_LIMITS, TRIAL_MODELS, type TrialRole, type TrialTask } from './real-model-coding-trial-v1.js'
import { parseTrialNetwork } from './trial-network-route.js'
import { z } from 'zod'
import { readJointDeploymentProof, type JointDeploymentProof } from './trial-joint-readiness.js'
import { isTokenTrialGrant, parseTokenTrialGrant, type TokenTrialGrant } from './trial-token-contract.js'
import { TrialTokenBudget, createTokenBudgetJournal, type TokenBudgetEvent } from './trial-token-budget.js'
import { assertProtectedDockerJointTaskAuthority, readProtectedDockerJointTaskAuthority,
  assertProtectedDockerJointTaskModelStart,
  type ProtectedDockerJointTaskAuthority } from './controller-installation.js'
import { assertCurrentUserRunClaim, type CurrentUserInstallationAuthority, type CurrentUserRunPlan } from './current-user-authority.js'
import { assertConsumedUserGrant, type VerifiedUserGrant } from './current-user-grant.js'

export type TrialLiveConsent = Readonly<{ kind: 'TERMINAL_LIVE_CONSENT' | 'TEST_ONLY_CONSENT' }>
type ConsentState = { root: string; task: TrialTask; authorization: Readonly<Record<string, unknown>>;
  owner?: object; used: Set<TrialRole>; stopped: boolean }
const consents = new WeakMap<object, ConsentState>()
export const TRIAL_RISK_CONFIRMATION = '我确认本次最多进行两次真实模型 API 请求，并接受精确输入 Token 上限与实际金额上限尚未验证的风险。'

const finite = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const nonnegative = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const billingSchema = z.object({ protocol: z.literal('provider-enforced-billing-ceiling-v1'),
  currency: z.enum(['USD', 'CNY']), providerId: z.string().min(1), model: z.string().min(1), endpoint: z.string().url(),
  sourceReference: z.string().min(1).max(512), reviewedBy: z.string().min(1).max(128),
  validUntil: z.string().datetime(), coverage: z.literal('ALL_BILLABLE_ITEMS'),
  inputTokenCeiling: finite.max(16000), outputTokenCeiling: finite.max(4096),
  inputPriceNanos: nonnegative, outputPriceNanos: nonnegative, requestFeeNanos: nonnegative }).strict()
const roleGrantSchema = z.object({ providerId: z.string().min(1), model: z.string().min(1), endpoint: z.string().url(),
  maxRequests: finite.max(1), maxInputTokens: finite, maxOutputTokens: finite, maxCostNanos: finite,
  maxWireBytes: finite.max(32000), evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/), billing: billingSchema }).strict()
const feeGrantSchema = z.object({ protocol: z.literal('formal-joint-fee-grant-v1'), grantId: z.string().uuid(),
  authorityId: z.string().min(1).max(128), taskId: z.string().min(1), runId: z.string().min(1),
  taskDigest: z.string().regex(/^[a-f0-9]{64}$/), attempts: z.object({ A: z.string(), B: z.string() }).strict(),
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), currency: z.enum(['USD', 'CNY']),
  maxRequests: finite.max(2), maxTokens: finite, maxCostNanos: finite,
  roles: z.object({ SUPERVISOR: roleGrantSchema, EXECUTOR: roleGrantSchema }).strict() }).strict()
export type BoundedTrialGrant = z.infer<typeof feeGrantSchema>
export type FormalTrialGrant = BoundedTrialGrant | TokenTrialGrant
export function parseFormalTrialGrant(value: unknown, task: TrialTask): FormalTrialGrant {
  return isTokenTrialGrant(value) ? parseTokenTrialGrant(value, task) : parseBoundedTrialGrant(value, task)
}
export type BoundedTrialConsent = Readonly<{ kind: 'BOUNDED_LIVE_CONSENT' | 'BOUNDED_OFFLINE_CONSENT' }>
type BoundedState = { task: TrialTask; grant: FormalTrialGrant; root: string; owner?: object; stopped: boolean;
  requests: number; tokens: number; cost: bigint; roles: Set<TrialRole>; ledger: Record<string, unknown>[];
  assertAuthority?: () => void }
const boundedConsents = new WeakMap<object, BoundedState>()
function feeError(code: string): never { throw new Error('TRIAL_FEE_' + code) }

export function parseBoundedTrialGrant(value: unknown, task: TrialTask): BoundedTrialGrant {
  const grant = feeGrantSchema.parse(value)
  if (grant.taskId !== task.taskId || grant.runId !== task.runId || grant.taskDigest !== sha256Canonical(task)
    || grant.attempts.A !== `${task.runId}-attempt-A` || grant.attempts.B !== `${task.runId}-attempt-B`
    || Date.parse(grant.issuedAt) > Date.now() || Date.now() >= Date.parse(grant.expiresAt)
    || Date.parse(grant.issuedAt) >= Date.parse(grant.expiresAt)) feeError('AUTHORIZATION_BINDING_REJECTED')
  let requiredTokens = 0, requiredCost = 0n
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const entry = grant.roles[role], fixed = CONFIRMED_TRIAL_PROVIDERS[role], bill = entry.billing
    if (entry.model !== fixed.model || entry.providerId !== fixed.providerId || entry.endpoint !== fixed.allowedEndpoint
      || bill.currency !== grant.currency || bill.providerId !== entry.providerId || bill.model !== entry.model || bill.endpoint !== entry.endpoint
      || Date.parse(bill.validUntil) < Date.parse(grant.expiresAt) || bill.inputTokenCeiling > entry.maxInputTokens
      || bill.outputTokenCeiling > entry.maxOutputTokens || bill.inputTokenCeiling + bill.outputTokenCeiling > grant.maxTokens
      || ceilingCost(bill, bill.inputTokenCeiling, bill.outputTokenCeiling) > BigInt(entry.maxCostNanos)) feeError('BILLING_CEILING_UNPROVEN')
    requiredTokens += bill.inputTokenCeiling + bill.outputTokenCeiling
    requiredCost += ceilingCost(bill, bill.inputTokenCeiling, bill.outputTokenCeiling)
  }
  // Both requests are necessary. Reject an impossible joint budget before the
  // first paid request, even if the first response might cost less than its cap.
  if (grant.maxRequests !== 2 || grant.maxTokens < requiredTokens
    || BigInt(grant.maxCostNanos) < requiredCost) feeError('JOINT_BUDGET_INSUFFICIENT')
  return grant
}

function ceilingCost(bill: BoundedTrialGrant['roles']['SUPERVISOR']['billing'], input: number, output: number): bigint {
  return BigInt(input) * BigInt(bill.inputPriceNanos) + BigInt(output) * BigInt(bill.outputPriceNanos) + BigInt(bill.requestFeeNanos)
}

function issueBoundedConsent(root: string, task: TrialTask, grant: unknown, kind: BoundedTrialConsent['kind']) {
  const token = Object.freeze({ kind })
  boundedConsents.set(token, { root, task: structuredClone(task), grant: parseFormalTrialGrant(grant, task),
    stopped: false, requests: 0, tokens: 0, cost: 0n, roles: new Set(), ledger: [] })
  return token
}

export function createTestOnlyBoundedTrialConsent(task: TrialTask, grant: unknown): BoundedTrialConsent {
  return issueBoundedConsent('OFFLINE_ONLY', task, grant, 'BOUNDED_OFFLINE_CONSENT')
}

/** A protected pre-model TaskGrant is the source; JSON and a caller key are not.
 * Candidate review and Checkpoint decisions remain the existing human controls. */
export function createDockerJointBoundedTrialConsent(authority: ProtectedDockerJointTaskAuthority): BoundedTrialConsent {
  assertProtectedDockerJointTaskAuthority(authority)
  assertProtectedDockerJointTaskModelStart(authority)
  const state = readProtectedDockerJointTaskAuthority(authority)
  if (!isTokenTrialGrant(state.tokenGrant)) throw new Error('DOCKER_JOINT_TOKEN_TASK_AUTHORITY_REQUIRED')
  const consent = issueBoundedConsent(state.runRoot, state.task, state.tokenGrant, 'BOUNDED_LIVE_CONSENT')
  boundedConsents.get(consent)!.assertAuthority = () => {
    assertProtectedDockerJointTaskAuthority(authority)
    assertProtectedDockerJointTaskModelStart(authority)
  }
  return consent
}

/** User-level authority is explicitly Owner-controlled, not protected M2 trust. */
export function createCurrentUserBoundedTrialConsent(installation: CurrentUserInstallationAuthority,
  plan: CurrentUserRunPlan, task: TrialTask, grant: TokenTrialGrant, paid: VerifiedUserGrant): BoundedTrialConsent {
  const current = () => {
    assertCurrentUserRunClaim(installation, plan, sha256Canonical(task))
    const receipt = assertConsumedUserGrant(paid, 'PAID_MODEL_CALL', { taskId: task.taskId, runId: task.runId,
      versionId: plan.versionId, installationRoot: plan.installationRoot, tokenGrantDigest: sha256Canonical(grant) })
    if (receipt.pid !== process.pid) throw new Error('USER_PAID_GRANT_PROCESS_REJECTED')
    if (task.taskId !== plan.taskId || task.runId !== plan.runId || grant.limits.maxRunTokens !== plan.limits.tokens
      || grant.limits.maxSupervisorRequests !== plan.limits.supervisorRequests || grant.limits.maxExecutorRequests !== plan.limits.executorRequests
      || grant.limits.maxRunDurationMs !== plan.limits.durationMs || grant.limits.maxAutomaticRetries !== 0
      || grant.expiresAt !== plan.expiresAt || grant.extensionAuthority.extensible) throw new Error('USER_PAID_SCOPE_REJECTED')
  }
  current()
  const consent = issueBoundedConsent(path.join(plan.dataRoot, 'runs', plan.runId), task, grant, 'BOUNDED_LIVE_CONSENT')
  boundedConsents.get(consent)!.assertAuthority = current
  return consent
}

export function readBoundedTrialConsent(value: unknown, task: TrialTask, mode: 'LIVE' | 'OFFLINE') {
  const state = value && typeof value === 'object' ? boundedConsents.get(value) : undefined
  const kind = mode === 'LIVE' ? 'BOUNDED_LIVE_CONSENT' : 'BOUNDED_OFFLINE_CONSENT'
  if (!state || (value as BoundedTrialConsent).kind !== kind || state.stopped
    || sha256Canonical(state.task) !== sha256Canonical(task)) feeError('CAPABILITY_REQUIRED')
  state.assertAuthority?.()
  parseFormalTrialGrant(state.grant, task)
  return Object.freeze({ root: state.root, grant: structuredClone(state.grant) })
}

export function bindBoundedTrialConsent(value: unknown, task: TrialTask, mode: 'LIVE' | 'OFFLINE') {
  readBoundedTrialConsent(value, task, mode)
  const state = boundedConsents.get(value as object)!
  if (isTokenTrialGrant(state.grant)) feeError('V1_V2_MODE_MISMATCH')
  if (state.owner) feeError('ALREADY_BOUND')
  const owner = Object.freeze({}); state.owner = owner
  const current = () => { readBoundedTrialConsent(value, task, mode); if (state.owner !== owner) feeError('OWNER_REJECTED') }
  return Object.freeze({
    assertRequest(taskId: string, runId: string) {
      current(); if (taskId !== task.taskId || runId !== task.runId) feeError('CROSS_RUN_REJECTED')
    },
    reserve(role: TrialRole, endpoint: string, body: string) {
      current()
      const grant = state.grant as BoundedTrialGrant
      const entry = grant.roles[role], bill = entry.billing
      const request = JSON.parse(body) as Record<string, unknown>
      const reservedTokens = bill.inputTokenCeiling + bill.outputTokenCeiling
      const reservedCost = ceilingCost(bill, bill.inputTokenCeiling, bill.outputTokenCeiling)
      if (endpoint !== entry.endpoint || request.model !== entry.model || request.stream !== false
        || Object.keys(request).some(key => !['model', 'input', 'instructions', 'max_output_tokens', 'stream', 'tools', 'tool_choice', 'store', 'metadata'].includes(key))
        || Buffer.byteLength(body) > entry.maxWireBytes || !Number.isSafeInteger(request.max_output_tokens)
        || Number(request.max_output_tokens) < 1 || Number(request.max_output_tokens) > bill.outputTokenCeiling
        || state.roles.has(role) || (role === 'EXECUTOR' && !state.roles.has('SUPERVISOR'))
        || state.requests + 1 > grant.maxRequests || state.tokens + reservedTokens > grant.maxTokens
        || state.cost + reservedCost > BigInt(grant.maxCostNanos)) feeError('PRE_SEND_REJECTED')
      state.roles.add(role); state.requests++; state.tokens += reservedTokens; state.cost += reservedCost
      const record: Record<string, unknown> = { role, grantId: state.grant.grantId, taskId: task.taskId, runId: task.runId,
        attempts: state.grant.attempts, requestSha256: sha256Canonical(request), wireBytes: Buffer.byteLength(body),
        reservedTokens, reservedCostNanos: reservedCost.toString(), status: 'RESERVED' }
      state.ledger.push(record)
      let settled = false
      return Object.freeze({
        settle(model: unknown, usage: unknown, responseSha256: string) {
          current()
          if (settled) feeError('SETTLEMENT_REPLAY')
          const parsed = z.object({ input_tokens: nonnegative, output_tokens: nonnegative, total_tokens: nonnegative }).parse(usage)
          if (model !== entry.model || parsed.input_tokens > bill.inputTokenCeiling || parsed.output_tokens > bill.outputTokenCeiling
            || parsed.total_tokens !== parsed.input_tokens + parsed.output_tokens || !/^[a-f0-9]{64}$/.test(responseSha256)) feeError('USAGE_CEILING_REJECTED')
          const cost = ceilingCost(bill, parsed.input_tokens, parsed.output_tokens)
          settled = true; state.tokens -= reservedTokens - parsed.total_tokens; state.cost -= reservedCost - cost
          Object.assign(record, { status: 'SETTLED_USAGE_UPPER_BOUND_NOT_INVOICE', usage: structuredClone(parsed),
            responseSha256, settledCostNanos: cost.toString() })
        },
        uncertain() {
          if (!settled) { state.stopped = true; record.status = 'UNCERTAIN_FULL_RESERVATION_RETAINED' }
        },
      })
    },
    snapshot: () => structuredClone({ grantId: state.grant.grantId, stopped: state.stopped, requests: state.requests,
      tokens: state.tokens, costNanos: state.cost.toString(), ledger: state.ledger }),
    stop() { state.stopped = true },
  })
}

const boundedTerminalClaims = new WeakSet<object>()

/** The same protected deployment/consent capability owns v2. An injected ledger is offline only. */
export function bindTokenTrialConsent(value: unknown, task: TrialTask, mode: 'LIVE' | 'OFFLINE',
  observe?: (event: TokenBudgetEvent) => void, offlineAppend?: (event: TokenBudgetEvent) => void) {
  const current = readBoundedTrialConsent(value, task, mode), state = boundedConsents.get(value as object)!
  if (!isTokenTrialGrant(current.grant) || state.owner || (mode === 'LIVE' && offlineAppend)) throw new Error('TRIAL_TOKEN_CONSENT_MODE_OR_OWNER_REJECTED')
  state.owner = Object.freeze({})
  let journal: ReturnType<typeof createTokenBudgetJournal> | undefined
  try {
    journal = mode === 'LIVE' ? createTokenBudgetJournal(path.join(current.root, 'run-budget-v2.jsonl')) : undefined
    const budget = new TrialTokenBudget({ grant: current.grant, task, evidenceRef: mode === 'LIVE' ? 'run-budget-v2.jsonl' : 'OFFLINE_BUDGET_EVENTS',
      append: event => { if (journal) journal.append(event); else offlineAppend?.(event); observe?.(event) } })
    return Object.freeze({ budget, assertCurrent: () => state.assertAuthority?.(), close: () => journal?.close() })
  } catch (error) {
    journal?.close()
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error('TRIAL_TOKEN_RESTART_REQUIRES_TRUSTED_CHECKPOINT_REAUTHORIZATION')
    throw error
  }
}

export async function confirmBoundedTrialInTerminal(proof: JointDeploymentProof): Promise<BoundedTrialConsent> {
  const deployment = readJointDeploymentProof(proof)
  if (deployment.deployment.executionMode !== 'FORMAL_WINDOWS_JOINT_V1' || deployment.configuration.testOnly) feeError('CAPABILITY_REQUIRED')
  if (!process.stdin.isTTY || !process.stdout.isTTY) feeError('TRUSTED_TERMINAL_REQUIRED')
  if (boundedTerminalClaims.has(proof)) feeError('TERMINAL_CONFIRMATION_REPLAY')
  boundedTerminalClaims.add(proof)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const tokenMode = isTokenTrialGrant(deployment.configuration.feeGrant)
    console.log(JSON.stringify({ runGrant: deployment.configuration.feeGrant, digest: sha256Canonical(deployment.configuration.feeGrant) }))
    const expected = `AUTHORIZE ${deployment.task.runId} ${sha256Canonical(deployment.configuration.feeGrant)}`
    if (await terminal.question(`${tokenMode ? 'Token budget; local estimates and remote usage are separate. Paid calls require this approval; tokens do not cap monetary spending.' : 'Finite joint execution fees.'} Type ${expected} or REJECT: `) !== expected) feeError('HUMAN_REJECTED')
    return issueBoundedConsent(deployment.configuration.sessionRoot, deployment.task, deployment.configuration.feeGrant, 'BOUNDED_LIVE_CONSENT')
  } finally { terminal.close() }
}

function issue(root: string, task: TrialTask, kind: TrialLiveConsent['kind']): TrialLiveConsent {
  const token = Object.freeze({ kind })
  consents.set(token, { root, task: structuredClone(task), used: new Set(), stopped: false,
    authorization: Object.freeze({ kind: 'REAL_MODEL_CODING_TRIAL_V1_USER_AUTHORIZATION',
      taskDigest: sha256Canonical(task), configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS),
      models: TRIAL_MODELS, limits: TRIAL_LIMITS, confirmedBy: 'trusted-interactive-terminal',
      riskAcceptance: 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST',
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() }) })
  return token
}

function current(value: unknown, kind: TrialLiveConsent['kind']): ConsentState {
  const state = value && typeof value === 'object' ? consents.get(value) : undefined
  if (!state || (value as TrialLiveConsent).kind !== kind || state.stopped
    || Date.now() >= Date.parse(String(state.authorization.expiresAt))) throw new Error('LIVE_PROVIDER_READINESS_BLOCKED')
  return state
}

export function assertLiveTrialConsent(value: unknown): void { current(value, 'TERMINAL_LIVE_CONSENT') }

export function readLiveTrialAuthorization(value: unknown, root: string, task: TrialTask) {
  const state = current(value, 'TERMINAL_LIVE_CONSENT')
  if (state.root !== root || sha256Canonical(state.task) !== sha256Canonical(task)) throw new Error('TRIAL_CONSENT_BINDING_MISMATCH')
  return state.authorization
}

function bind(value: unknown, task: TrialTask, kind: TrialLiveConsent['kind']) {
  const state = current(value, kind)
  if (state.owner || sha256Canonical(state.task) !== sha256Canonical(task)) throw new Error('TRIAL_CONSENT_ALREADY_BOUND_OR_WRONG_TASK')
  const owner = Object.freeze({})
  state.owner = owner
  return Object.freeze({
    assertRequest(taskId: string, runId: string) {
      current(value, kind)
      if (state.owner !== owner || taskId !== task.taskId || runId !== task.runId) throw new Error('TRIAL_LIVE_REQUEST_BINDING_MISMATCH')
    },
    claim(role: TrialRole) {
      current(value, kind)
      if (state.owner !== owner || state.used.has(role) || state.used.size >= 2
        || (role === 'EXECUTOR' && !state.used.has('SUPERVISOR'))) throw new Error('TRIAL_LIVE_PHYSICAL_BUDGET_EXHAUSTED')
      state.used.add(role)
    },
    stop() { state.stopped = true },
  })
}

export function bindLiveTrialConsent(value: unknown, task: TrialTask) { return bind(value, task, 'TERMINAL_LIVE_CONSENT') }

export function createTestOnlyTrialConsent(task: TrialTask) {
  const token = issue('TEST_ONLY', task, 'TEST_ONLY_CONSENT')
  return Object.freeze({ token, bind: () => bind(token, task, 'TEST_ONLY_CONSENT') })
}

export async function confirmLiveTrialInTerminal(root: string): Promise<TrialLiveConsent> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('TRIAL_TRUSTED_TERMINAL_REQUIRED')
  const { inspectFrozenTrial } = await import('./real-model-provider-readiness.js')
  const canonical = await realpath(root)
  const frozen = await inspectFrozenTrial(canonical)
  const task = JSON.parse(await readFile(path.join(canonical, 'task.json'), 'utf8')) as TrialTask
  const network = parseTrialNetwork(task.network)
  if (task.modelTimeoutMs !== TRIAL_LIMITS.timeoutMs) throw new Error('TRIAL_FROZEN_TIMEOUT_REQUIRED')
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    if (!process.env[`MINICODE_${role}_API_KEY`]?.trim()) throw new Error(`TRIAL_${role}_CREDENTIAL_MISSING`)
  }
  console.log('MiniCode Real-Model Coding Trial V1')
  console.log(JSON.stringify({ taskId: task.taskId, taskDigest: frozen.taskDigest, configuration: CONFIRMED_TRIAL_PROVIDERS,
    maximumPhysicalRequests: 2, supervisorMaximum: 1, executorMaximum: 1, concurrency: 1, retries: 0, automaticRepairs: 0,
    requestTimeoutMs: TRIAL_LIMITS.timeoutMs, network, inputMessageBytes: TRIAL_LIMITS.maxInputBytes,
    wireRequestBytes: 32000, outputParameterLimit: TRIAL_LIMITS.maxOutputTokens, exactInputTokenBound: 'UNVERIFIED',
    verifiedMonetaryCap: 'NO', actualApiPrices: 'UNVERIFIED' }, null, 2))
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const response = await terminal.question(`请输入以下完整确认语句，其他输入或退出均停止：\n${TRIAL_RISK_CONFIRMATION}\n> `)
    if (response !== TRIAL_RISK_CONFIRMATION) throw new Error('TRIAL_API_CONSENT_REJECTED')
    if ((await inspectFrozenTrial(canonical)).taskDigest !== frozen.taskDigest) throw new Error('FROZEN_TASK_CHANGED')
    return issue(canonical, task, 'TERMINAL_LIVE_CONSENT')
  } finally { terminal.close() }
}
