import { randomUUID } from 'node:crypto'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import type { TrialTask, TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'
import type { BoundedTrialGrant } from '../src/multi-agent/trial-live-consent.js'

export function offlineFeeGrant(task: TrialTask): BoundedTrialGrant {
  const billing = { protocol: 'provider-enforced-billing-ceiling-v1' as const, sourceReference: 'OFFLINE_TEST_QUOTE_NOT_REAL_PRICING',
    reviewedBy: 'isolated-test-authority', validUntil: new Date(Date.now() + 3600000).toISOString(),
    coverage: 'ALL_BILLABLE_ITEMS' as const, inputTokenCeiling: 16000, outputTokenCeiling: 4096,
    inputPriceNanos: 1, outputPriceNanos: 2, requestFeeNanos: 10 }
  const role = (name: TrialRole) => {
    const quote = { ...billing, currency: 'USD' as const, providerId: CONFIRMED_TRIAL_PROVIDERS[name].providerId,
      model: CONFIRMED_TRIAL_PROVIDERS[name].model, endpoint: CONFIRMED_TRIAL_PROVIDERS[name].allowedEndpoint }
    return { providerId: CONFIRMED_TRIAL_PROVIDERS[name].providerId,
    model: CONFIRMED_TRIAL_PROVIDERS[name].model, endpoint: CONFIRMED_TRIAL_PROVIDERS[name].allowedEndpoint,
    maxRequests: 1, maxInputTokens: 16000, maxOutputTokens: 4096, maxCostNanos: 30000, maxWireBytes: 32000,
    evidenceSha256: sha256Canonical(quote), billing: quote }
  }
  return { protocol: 'formal-joint-fee-grant-v1', grantId: randomUUID(), authorityId: 'OFFLINE_TEST_ONLY',
    taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task),
    attempts: { A: `${task.runId}-attempt-A`, B: `${task.runId}-attempt-B` },
    issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 1800000).toISOString(),
    currency: 'USD', maxRequests: 2, maxTokens: 40192, maxCostNanos: 60000,
    roles: { SUPERVISOR: role('SUPERVISOR'), EXECUTOR: role('EXECUTOR') } }
}
