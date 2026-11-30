import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const handoff = process.env.CAUSETRAIL_P2_HANDOFF_TEST_ROOT
test('background permit binds both signatures and the exact reviewed request and stops on revocation', { skip: !handoff }, async () => {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'ct-background-approval-'))
  for (const name of ['Owner-Batch-Approval.mjs', 'Owner-Approval.mjs', 'Handoff-Common.mjs']) {
    copyFileSync(path.join(handoff, name), path.join(root, name))
  }
  writeFileSync(path.join(root, 'HANDOFF_INPUTS.json'), JSON.stringify({ schema: 'causetrail.user-trust-root-handoff-inputs.v1',
    output: root, rootActivation: { publicDirectory: root }, subject: { sid: 'isolated-fixture' }, versionId: 'test', installationRoot: root }))
  mkdirSync(path.join(root, 'signed-grants'))
  const load = name => import(pathToFileURL(path.join(root, name)).href)
  const { canonicalSha, purposes } = await load('Handoff-Common.mjs')
  const { writeBackgroundApproval, assertBackgroundApproval, backgroundReviewDocument } = await load('Owner-Batch-Approval.mjs')
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const hash = 'a'.repeat(64), signed = { index: { sha256: 'b'.repeat(64) } }
  const requests = { r: { rootSha256: hash, runId: 'fixture-run', attemptId: 'fixture-attempt', issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 7200000).toISOString(), controller: { sha256: hash }, binding: { sha256: hash } },
    release: { root: { bits: 2048, key: publicKey } }, index: { sha256: hash },
    scopes: Object.fromEntries(purposes.map(purpose => [purpose, { limit: 1 }])),
    values: { task: { objective: 'fixture objective', runnerPath: path.join(root, 'check.mjs'), manifest: ['src/a.ts'] } } }
  assert.throws(() => assertBackgroundApproval(requests, signed), /ENOENT/)
  assert.throws(() => writeBackgroundApproval(requests, signed.index, hash, privateKey), /REVIEW_CHANGED/)
  writeBackgroundApproval(requests, signed.index, canonicalSha(backgroundReviewDocument(requests)), privateKey)
  assert.doesNotThrow(() => assertBackgroundApproval(requests, signed))
  assert.throws(() => assertBackgroundApproval(requests, { index: { sha256: hash } }), /SCOPE_REJECTED/)
  assert.throws(() => assertBackgroundApproval({ ...requests, scopes: { ...requests.scopes, PAID_MODEL_CALL: { limit: 2 } } }, signed), /SCOPE_REJECTED/)
  const foreign = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey
  assert.throws(() => assertBackgroundApproval({ ...requests, release: { root: { bits: 2048, key: foreign } } }, signed), /SIGNATURE_REJECTED/)
  writeFileSync(path.join(root, 'BACKGROUND_REVOKED.json'), '{}', { flag: 'wx' })
  assert.throws(() => assertBackgroundApproval(requests, signed), /PRIOR_STATE_EXISTS/)
})
