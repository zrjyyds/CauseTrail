import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { FORMAL_TOKEN_LIMITS, type TokenTrialGrant, type BudgetExtensionPayload } from '../src/multi-agent/trial-token-contract.js'
import { TrialTokenBudget, type BudgetResumePoint, type TokenBudgetEvent, type BudgetExtensionRequest } from '../src/multi-agent/trial-token-budget.js'
import type { TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'

const keys = generateKeyPairSync('ed25519')
export function signTokenExtension(grant: TokenTrialGrant, request: BudgetExtensionRequest) {
  if (!('keyId' in grant.extensionAuthority)) throw new Error('OFFLINE_EXTENSION_KEY_REQUIRED')
  const payload: BudgetExtensionPayload = { protocol: 'formal-joint-token-extension-v2', approvalId: randomUUID(), requestId: request.requestId,
    grantId: grant.grantId, grantDigest: sha256Canonical(grant), taskId: grant.taskId, runId: grant.runId, attemptId: request.attemptId,
    authorityId: grant.authorityId, keyId: grant.extensionAuthority.keyId, previousBudgetDigest: request.previousBudgetDigest, pauseDigest: request.pauseDigest,
    limits: request.requestedLimits, issuedAt: new Date().toISOString(), expiresAt: grant.expiresAt, decision: 'APPROVE' }
  return { payload, signature: sign(null, Buffer.from(canonicalJson(payload)), keys.privateKey).toString('base64') }
}
export const h = 'a'.repeat(64)
export function tokenFixture(changes: Partial<TokenTrialGrant['limits']> = {}, clock?: { utc: () => number; monotonic: () => number }) {
  const task: TrialTask = { taskId: 'token-task', runId: 'token-run', objective: 'offline', requirements: [], initialSource: '',
    sourcePath: 'C:\offline\source.ts', runnerPath: 'C:\offline\check.mjs', runnerSha256: h, runBudgetMode: 'TOKEN_V2',
    modelTimeoutMs: changes.maxModelRequestDurationMs ?? 1000 }
  const now = clock?.utc() ?? Date.now()
  const grant: TokenTrialGrant & { extensionAuthority: { authorityId: string; keyId: string; publicKeySpki: string; extensible: boolean } } = { protocol: 'formal-joint-token-grant-v2', grantId: randomUUID(), authorityId: 'OFFLINE_REVIEWER',
    taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task), attempts: { A: 'token-run-attempt-A', B: 'token-run-attempt-B' },
    issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    limits: { ...FORMAL_TOKEN_LIMITS, maxModelRequestDurationMs: 1000, ...changes },
    roles: Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => [role, { providerId: CONFIRMED_TRIAL_PROVIDERS[role].providerId,
      model: CONFIRMED_TRIAL_PROVIDERS[role].model, endpoint: CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint, contextWindowTokens: 8000,
      maxInputTokens: 4000, maxOutputTokens: 100, maxWireBytes: 3000, usageFormat: role === 'SUPERVISOR' ? 'RESPONSES' : 'PROMPT_COMPLETION',
      outputLimitParameter: 'max_output_tokens', capabilityEvidence: 'OFFLINE_FIXTURE_NOT_REMOTE_EVIDENCE', capabilityStatus: 'REVIEWED_CONFIGURATION_REMOTE_UNVERIFIED' }])) as TokenTrialGrant['roles'],
    extensionAuthority: { authorityId: 'OFFLINE_REVIEWER', keyId: 'offline-key', publicKeySpki: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), extensible: true },
    riskAcceptance: 'TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP' }
  const events: TokenBudgetEvent[] = [], point: BudgetResumePoint = { attemptId: grant.attempts.A, stage: 'EXECUTOR_CANDIDATE', sourceSha256: h,
    workspaceDigest: h, runtimeDigest: h, candidateSha256: null, checkpoint: null, validatorSourceSha256: null }
  const budget = new TrialTokenBudget({ grant, task, clock, evidenceRef: 'OFFLINE.jsonl', append: event => events.push(event) })
  budget.setResumePoint(point)
  const request = (id: string, role: 'SUPERVISOR' | 'EXECUTOR' = 'SUPERVISOR') => {
    const permit = budget.reserve(role, id, budget.snapshot().resumePoint!.attemptId, 2100)
    budget.dispatched(id, grant.roles[role].endpoint, JSON.stringify({ model: grant.roles[role].model, input: [], stream: false, max_output_tokens: permit.maxOutputTokens }))
    return permit
  }
  const settle = (id: string, input = 100, output = 50) => budget.settle(id, { input_tokens: input, output_tokens: output, total_tokens: input + output },
    { model: grant.roles.SUPERVISOR.model, id: 'response-' + id, sha256: h })
  const extension = (alter?: (payload: BudgetExtensionPayload) => void) => {
    const pending = budget.snapshot().pending!
    const payload: BudgetExtensionPayload = { protocol: 'formal-joint-token-extension-v2', approvalId: randomUUID(), requestId: pending.requestId,
      grantId: grant.grantId, grantDigest: sha256Canonical(grant), authorityId: grant.authorityId, keyId: grant.extensionAuthority.keyId,
      taskId: task.taskId, runId: task.runId, attemptId: pending.attemptId, previousBudgetDigest: pending.previousBudgetDigest, pauseDigest: pending.pauseDigest,
      limits: pending.requestedLimits, issuedAt: new Date(clock?.utc() ?? Date.now()).toISOString(), expiresAt: grant.expiresAt, decision: 'APPROVE' }
    alter?.(payload)
    return { payload, signature: sign(null, Buffer.from(canonicalJson(payload)), keys.privateKey).toString('base64') }
  }
  return { task, grant, budget, point, events, request, settle, extension }
}
