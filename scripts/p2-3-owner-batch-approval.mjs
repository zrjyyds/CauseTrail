import { constants, randomBytes, sign, verify } from 'node:crypto'
import path from 'node:path'
import { absent, canonical, canonicalSha, config, json, need, purposes, requireOwner, signedDirectory, writeJson } from './Handoff-Common.mjs'
import { assertWindow, dialogWait, reviewDirectory, runOwnerDialog, validateDecision } from './Owner-Approval.mjs'

const approvalPath = path.join(signedDirectory, 'BACKGROUND_APPROVAL.json')
const revokedPath = path.join(config.output, 'BACKGROUND_REVOKED.json')
const phase = 'APPROVE_BACKGROUND_RUN'

export function backgroundReviewDocument({ r, index, scopes, values }) {
  return {
    action: 'Authorize this release and this Run once', owner: config.subject,
    versionId: config.versionId, installationRoot: config.installationRoot,
    requestSha256: index.sha256, controller: r.controller, package: r.controllerPackage, binding: r.binding,
    taskId: r.taskId, runId: r.runId, attemptId: r.attemptId, issuedAt: r.issuedAt, expiresAt: r.expiresAt,
    objective: values.task.objective, workspace: path.dirname(values.task.runnerPath),
    files: values.task.manifest, tools: ['write_file', 'run_command'],
    outbound: 'Task requirements, approved files, plan, and request identity on the listed HTTPS routes',
    stages: ['SIGN_EXACT_GRANTS', ...(config.acceptedVersion ? ['VERIFY_ALREADY_ACCEPTED_VERSION'] : ['INSTALL', 'INDEPENDENT_INSPECTION', 'FINALIZE']),
      'RUN_ONCE', 'INDEPENDENT_READBACK'],
    ...(config.experiment && { experiments: json(config.experiment.path).review }),
    ...(config.repair && { repair: json(config.repair.path).review }),
    ...(config.ordinary && { sourceWorkspace: config.ordinary.workspace, sourceTaskSha256: config.ordinary.input.sha256 }),
    scopes: purposes.map(purpose => ({ purpose, scope: scopes[purpose] })), maximumUses: 1, automaticRetries: 0,
    note: 'The local Token limit is not a provider billing cap. Codex2API upstream model identity is unverified.',
  }
}

export function approveBackgroundRun(requests) {
  requireOwner()
  absent(revokedPath)
  const document = backgroundReviewDocument(requests), reviewSha256 = canonicalSha(document)
  const packet = { phase, nonce: randomBytes(16).toString('hex'), reviewSha256,
    title: document.action, review: JSON.stringify(document, null, 2).replaceAll('\n', '\r\n') }
  const { diagnostics, exitedCleanly, response } = runOwnerDialog(packet, dialogWait(requests.r))
  writeJson(path.join(reviewDirectory, phase + '-DIALOG.json'), diagnostics)
  need(exitedCleanly, 'OWNER_BACKGROUND_DIALOG_FAILED')
  const decision = validateDecision(packet, response)
  writeJson(path.join(reviewDirectory, phase + '.json'), { phase, decision, nonce: packet.nonce, reviewSha256, review: document })
  need(decision === 'APPROVED', 'OWNER_DECLINED_STOP')
  assertWindow(requests.r)
  return reviewSha256
}

function payload(requests, signedIndex, reviewSha256) {
  return { schema: 'causetrail.owner-background-dispatch.v1', rootSha256: requests.r.rootSha256,
    reviewSha256, requestSha256: requests.index.sha256, signedIndexSha256: signedIndex.sha256,
    bindingSha256: requests.r.binding.sha256, controllerSha256: requests.r.controller.sha256,
    runId: requests.r.runId, attemptId: requests.r.attemptId, expiresAt: requests.r.expiresAt, maximumUses: 1,
    ...(config.experiment && { experimentManifestSha256: config.experiment.sha256 }),
    ...(config.repair && { repairEvidenceSha256: config.repair.sha256 }) }
}

export function writeBackgroundApproval(requests, signedIndex, reviewSha256, key) {
  absent(revokedPath)
  assertWindow(requests.r)
  need(reviewSha256 === canonicalSha(backgroundReviewDocument(requests)), 'OWNER_BACKGROUND_REVIEW_CHANGED')
  const approval = payload(requests, signedIndex, reviewSha256)
  const signature = sign('sha256', Buffer.from(canonical(approval)), { key, padding: constants.RSA_PKCS1_PADDING })
  return writeJson(approvalPath, { approval, signatureBase64: signature.toString('base64') })
}

export function assertBackgroundApproval(requests, signed, minimumMs = 3600000) {
  absent(revokedPath)
  assertWindow(requests.r, minimumMs)
  const { approval, signatureBase64 } = json(approvalPath)
  const expected = payload(requests, signed.index, canonicalSha(backgroundReviewDocument(requests)))
  need(canonical(approval) === canonical(expected) && typeof signatureBase64 === 'string', 'OWNER_BACKGROUND_SCOPE_REJECTED')
  const signature = Buffer.from(signatureBase64, 'base64')
  need(signature.toString('base64') === signatureBase64 && signature.length === requests.release.root.bits / 8
    && verify('sha256', Buffer.from(canonical(expected)),
      { key: requests.release.root.key, padding: constants.RSA_PKCS1_PADDING }, signature), 'OWNER_BACKGROUND_SIGNATURE_REJECTED')
}

export function revokeBackgroundRun() {
  requireOwner()
  writeJson(revokedPath, { schema: 'causetrail.owner-background-revocation.v1', runId: config.runId, at: new Date().toISOString() })
}
