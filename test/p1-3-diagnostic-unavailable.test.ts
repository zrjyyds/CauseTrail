/**
 * P1-3 targeted: diagnostic-unavailable explicitness + TASK_FINAL capture identity.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DiagnosticCapture } from '../src/web/diagnostic-capture.js'
import { captureTrialStep } from '../src/multi-agent/trial-step-diagnostics.js'
import { sha } from '../src/multi-agent/current-user-authority.js'
import { HistoryStore } from '../src/web/history-store.js'
import { loadControlledFaultInput } from '../src/web/controlled-fault-input.js'
import { trialVersionScopeSchema } from '../src/web/fault-context.js'

test('1. DiagnosticCapture construction failure is explicit (throws, not silent success)', () => {
  // A non-existent parent root cannot be created by the non-recursive mkdirSync in the ctor.
  assert.throws(() => new DiagnosticCapture('Z:/__no_such_root__/sub', { taskId: 't1', runId: 'r1' },
    { mode: 'OFFLINE_SSE_FIXTURE' }))
})

test('2. DiagnosticCapture persists and returns FAILED snapshot when root exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'ct-diag-'))
  try {
    const cap = new DiagnosticCapture(root, { taskId: 't2', runId: 'r2' }, { mode: 'OFFLINE_SSE_FIXTURE' })
    cap.observe({ taskId: 't2', runId: 'r2', requestId: 'req-1', eventId: 'e1', phase: 'STAGE_OBSERVED', role: 'EXECUTOR',
      providerId: 'x', model: 'm', stage: 'TRUSTED_EXECUTION' } as never)
    const result = cap.finish('FAILED')
    assert.equal(result.persisted, true)
    assert.equal(result.snapshot.outcome, 'FAILED')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('3. captureTrialStep requires a bound approved application (never silently succeeds)', () => {
  const bogus = { outputsRoot: 'Z:/x', domain: {}, application: {}, hostRequest: {}, stepId: 'B' } as never
  assert.throws(() => captureTrialStep(bogus))
})

test('multi-file failure capture retains distinct source witnesses for diagnostic replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ct-diag-'))
  try {
    mkdirSync(join(root, 'src'))
    const entries = [
      { id: 'source', kind: 'SOURCE', access: 'WRITE', relative: 'src/label.ts' },
      { id: 'source-2', kind: 'SOURCE', access: 'WRITE', relative: 'src/prefix.ts' },
      { id: 'source-3', kind: 'SOURCE', access: 'WRITE', relative: 'src/state.ts' },
      { id: 'test', kind: 'TEST_SCRIPT', access: 'READ', relative: 'check.mjs' },
    ] as const
    const sources = entries.map(file => {
      writeFileSync(join(root, file.relative), file.relative)
      return { ...file, authorizedSha256: sha(file.relative) }
    })
    const digest = sha('capture fixture')
    const versionScope = { source: 'APPROVED_TRIAL_HOST_REQUEST' as const, hostRequestDigest: digest, files: sources,
      executionPins: { programSha256: digest, preloadSha256: digest, nodeOptionsSha256: digest } }
    assert.equal(trialVersionScopeSchema.safeParse({ ...versionScope, files: [sources[0], sources[0], sources[3]] }).success, false)
    const execution = { executionDomainId: 'domain', domainAttemptId: 'attempt-12345678-1234-4123-8123-123456789abc',
      stepId: 'B', attemptId: 'run-attempt-B' }
    const identity = { taskId: 'task', runId: 'run' }
    const capture = new DiagnosticCapture(root, identity, { mode: 'OFFLINE_SSE_FIXTURE', runKind: 'CODING_TRIAL',
      execution, versionScope, versionSources: { root, files: sources }, observeProcessExit: false })
    capture.observe({ ...identity, execution, eventId: 'final-rejected', requestId: 'req-1', stage: 'TRUSTED_EXECUTION',
      role: 'EXECUTOR', providerId: 'trial-executor', model: 'deepseek-v4-pro-0813', phase: 'STAGE_REJECTED', code: 'RUN_FAILED' })
    assert.equal(capture.finish('FAILED').persisted, true)
    const replay = await loadControlledFaultInput(new HistoryStore(root, ''), capture.manifest.captureId, 'test-project')
    assert.deepEqual(replay.capture.versionObservation?.entries.map(({ id, sha256 }) => [id, sha256]),
      sources.map(file => [file.id, file.authorizedSha256]))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
