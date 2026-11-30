/**
 * P1-2B candidate identity consistency tests (PASS_OFFLINE): multi-file vs single-file
 * (TTL) digest contract, and review binding.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTrialCandidateReview, type TrialCandidate, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const multiDigest = (files: Record<string, string>) => digest(JSON.stringify(Object.keys(files).sort().map(k => [k, files[k]])))

const proposal = { plan: { steps: [] } } as never
const multiTask = {
  taskId: 't-mf', runId: 't-mf-r1', objective: 'multi-file', requirements: [], initialSource: '',
  sourcePath: 'src/index.ts', runnerPath: 'check.mjs', runnerSha256: 'r'.repeat(64),
  manifest: ['src/index.ts', 'src/helper.ts'], initialFiles: { 'src/index.ts': 'A', 'src/helper.ts': 'B' },
} as unknown as TrialTask

test('1. multi-file candidate review binds sorted canonical files digest', () => {
  const files = { 'src/helper.ts': 'B', 'src/index.ts': 'A' }
  const candidate: TrialCandidate = { source: JSON.stringify(files), files, responseText: '{}',
    sha256: multiDigest(files), taskDigest: sha256Canonical(multiTask), planDigest: sha256Canonical(proposal.plan) }
  assert.doesNotThrow(() => createTrialCandidateReview(multiTask, proposal, candidate))
})

test('2. single-file (TTL) candidate review still binds source digest, not file-set', () => {
  const singleTask = { ...multiTask, manifest: undefined, initialFiles: undefined } as unknown as TrialTask
  const candidate: TrialCandidate = { source: 'const x = 1', responseText: '{}',
    sha256: digest('const x = 1'), taskDigest: sha256Canonical(singleTask), planDigest: sha256Canonical(proposal.plan) }
  assert.doesNotThrow(() => createTrialCandidateReview(singleTask, proposal, candidate))
})

test('3. single-file candidate with file-set digest is rejected (TTL contract regression)', () => {
  const singleTask = { ...multiTask, manifest: undefined, initialFiles: undefined } as unknown as TrialTask
  const candidate: TrialCandidate = { source: 'const x = 1', responseText: '{}',
    sha256: multiDigest({ 'src/index.ts': 'const x = 1' }), taskDigest: sha256Canonical(singleTask), planDigest: sha256Canonical(proposal.plan) }
  assert.throws(() => createTrialCandidateReview(singleTask, proposal, candidate))
})

test('4. multi-file digest is order-independent', () => {
  assert.equal(multiDigest({ 'src/a.ts': '1', 'src/b.ts': '2' }), multiDigest({ 'src/b.ts': '2', 'src/a.ts': '1' }))
})
