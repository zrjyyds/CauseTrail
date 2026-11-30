import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { byteSha, collectFixedDiagnosisRows, detectExperimentSecret, diagnosisEndpoint, diagnosisModel, prepareDiagnosticRow, rowKey,
  verifyFixedDiagnosisCollection, verifyFixedDiagnosisRow, type DiagnosticRow } from './causetrail-experiment-diagnosis.js'
import { publishRagDiagnosisBytes } from '../src/multi-agent/supervisor-diagnosis-publication.js'

type Pin = { path: string; sha256: string }
type PriorExecution = { plan: Pin; approval: Pin; output: string; attempted: number; files: Pin[] }
export function readExtendedPlan(filename: string, sha256: string) {
  const bytes = readFileSync(filename)
  if (byteSha(bytes) !== sha256) throw new Error('EXTENDED_PLAN_PIN_REJECTED')
  const plan = JSON.parse(bytes.toString('utf8')) as {
    schema: string; rows: DiagnosticRow[]; review: { newRequests: number; model: string; endpoint: string };
    owner: Record<'common' | 'dialog' | 'config', Pin>; scoreIndexSha256: string; prior?: PriorExecution
  }
  const resumed = plan.schema === 'causetrail.extended-e2-fixed-posts.v2'
  if ((!resumed && plan.schema !== 'causetrail.extended-e2-fixed-posts.v1') || resumed !== Boolean(plan.prior)
    || plan.rows.length !== plan.review.newRequests + (plan.prior?.attempted ?? 0)
    || plan.rows.length % 3 || !plan.rows.length || plan.review.endpoint !== diagnosisEndpoint || plan.review.model !== diagnosisModel
    || new Set(plan.rows.map(rowKey)).size !== plan.rows.length
    || plan.rows.some((row, i) => row.group !== 'EVALUATION' || row.arm !== ['A', 'B', 'C'][i % 3]
      || Number(row.sample.slice(7)) <= 9 || row.sample !== plan.rows[i - i % 3].sample
      || JSON.stringify(row) !== JSON.stringify(prepareDiagnosticRow(row.sample, row.arm, row.group, row.evidence)))) {
    throw new Error('EXTENDED_PLAN_ROWS_REJECTED')
  }
  for (let i = 0; i < plan.rows.length; i += 3) {
    const [a, b, c] = plan.rows.slice(i, i + 3)
    if (a.evidence.length !== 1 || JSON.stringify(a.evidence[0]) !== JSON.stringify(b.evidence[0])
      || JSON.stringify(b.evidence) !== JSON.stringify(c.evidence)) throw new Error('EXTENDED_COMPARISON_REJECTED')
  }
  return plan
}

function readPinned(pin: Pin) {
  const stat = lstatSync(pin.path)
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(pin.path) !== pin.path || stat.size > 2 * 1024 * 1024) throw new Error('EXTENDED_PIN_FILE_REJECTED')
  const bytes = readFileSync(pin.path)
  if (byteSha(bytes) !== pin.sha256) throw new Error('EXTENDED_PIN_CHANGED')
  return bytes
}

export async function inspectExtendedScope(plan: ReturnType<typeof readExtendedPlan>) {
  const blocked = plan.rows.filter(row => detectExperimentSecret(Buffer.from(row.body)))
  if (blocked.length) throw new Error('EXTENDED_REQUEST_SCREEN_REJECTED')
  const prior = plan.prior
  if (!prior) return { pending: plan.rows, inherited: [] }
  readPinned(prior.plan)
  const previous = readExtendedPlan(prior.plan.path, prior.plan.sha256)
  const approval = JSON.parse(readPinned(prior.approval).toString('utf8'))
  if (previous.prior || JSON.stringify(previous.rows) !== JSON.stringify(plan.rows) || previous.scoreIndexSha256 !== plan.scoreIndexSha256
    || JSON.stringify(previous.owner) !== JSON.stringify(plan.owner)
    || approval.decision !== 'APPROVED' || approval.review?.planSha256 !== prior.plan.sha256 || prior.attempted !== 22
    || prior.approval.path !== path.join(path.dirname(prior.plan.path), 'owner-approval', 'approval.json')
    || prior.output !== path.join(path.dirname(prior.plan.path), 'diagnosis-evidence')) throw new Error('EXTENDED_PRIOR_BINDING_REJECTED')
  const used = plan.rows.slice(0, prior.attempted)
  if (JSON.stringify(readdirSync(prior.output).sort()) !== JSON.stringify(used.map(rowKey).sort())) throw new Error('EXTENDED_PRIOR_COVERAGE_REJECTED')
  const observed = used.flatMap(row => {
    const folder = path.join(prior.output, rowKey(row))
    return readdirSync(folder).map(name => path.join(folder, name))
  }).sort()
  if (JSON.stringify(observed) !== JSON.stringify(prior.files.map(pin => pin.path).sort())) throw new Error('EXTENDED_PRIOR_FILE_SET_REJECTED')
  for (const pin of prior.files) readPinned(pin)
  const inherited = []
  for (const [i, row] of used.entries()) {
    const result = await verifyFixedDiagnosisRow(prior.output, row, i === used.length - 1)
    if (i === used.length - 1 && (rowKey(row) !== 'sample-17-a' || result.status !== 'RESPONSE_SECRET_REJECTED')) {
      throw new Error('EXTENDED_PRIOR_STOP_REJECTED')
    }
    inherited.push({ ...result, origin: 'EXTENDED_INITIAL', ...(result.usage === undefined && { usage: null }),
      ...(result.rawSha256 === undefined && { rawSha256: null }), ...(result.status === 'RESPONSE_SECRET_REJECTED' && {
        detectorRule: 'NOT_RETAINED', usageStatus: 'USAGE_UNKNOWN', rawRetained: false }) })
  }
  return { pending: plan.rows.slice(prior.attempted), inherited }
}

async function main() {
  const [mode, sha256, ...extra] = process.argv.slice(2)
  if (!['verify', 'run', 'readback'].includes(mode) || extra.length || !/^[a-f0-9]{64}$/.test(sha256 ?? '')) throw new Error('EXTENDED_ARGUMENTS_REJECTED')
  const directory = path.dirname(fileURLToPath(import.meta.url))
  const filename = path.join(directory, 'EXTENDED_POST_PLAN.json')
  const output = path.join(directory, 'diagnosis-evidence')
  const plan = readExtendedPlan(filename, sha256)
  const { pending, inherited } = await inspectExtendedScope(plan)
  const verified = (pin: Pin) => {
    if (byteSha(readFileSync(pin.path)) !== pin.sha256) throw new Error('EXTENDED_OWNER_HELPER_CHANGED')
    return pathToFileURL(pin.path).href
  }
  verified(plan.owner.config)
  const common = await import(verified(plan.owner.common))
  common.requireOwner()
  verified(plan.owner.dialog)
  if (mode === 'verify') {
    console.log(JSON.stringify({ status: 'PASS_OFFLINE', planSha256: sha256, fixedPosts: plan.rows.length,
      inheritedAttempts: inherited.length, unsentRequests: pending.length, modelRequests: 0 }))
    return
  }
  if (mode === 'readback') {
    const result = await verifyFixedDiagnosisCollection({ sha256, output }, pending, inherited.length)
    console.log(JSON.stringify({ status: result.status, attempts: result.dispatchAttempts, responses: result.httpResponses, unknown: result.unknownOutcomes }))
    return
  }
  const approvalDirectory = path.join(directory, 'owner-approval')
  mkdirSync(approvalDirectory)
  const dialog = await import(verified(plan.owner.dialog))
  const opened = Date.now(), expiresAt = new Date(opened + 24 * 3600000).toISOString()
  const review = { planSha256: sha256, expiresAt, ...plan.review }
  const packet = { phase: 'APPROVE_BACKGROUND_RUN', nonce: randomBytes(16).toString('hex'), reviewSha256: common.canonicalSha(review),
    title: 'E2 Extended paid diagnosis authorization', review: JSON.stringify(review, null, 2).replaceAll('\n', '\r\n') }
  const shown = dialog.runOwnerDialog(packet, dialog.dialogWait({ issuedAt: new Date(opened).toISOString(), expiresAt }))
  const save = (name: string, value: unknown) => publishRagDiagnosisBytes(approvalDirectory, name, Buffer.from(JSON.stringify(value) + '\n'))
  await save('dialog.json', shown.diagnostics)
  if (!shown.exitedCleanly) throw new Error('EXTENDED_OWNER_DIALOG_FAILED')
  const decision = dialog.validateDecision(packet, shown.response)
  const decisionSha = await save('approval.json', { ...shown.response, review })
  if (decision !== 'APPROVED') throw new Error('EXTENDED_OWNER_DECLINED')
  const authorize = () => {
    if (Date.now() >= Date.parse(expiresAt) || existsSync(path.join(directory, 'REVOKED'))
      || byteSha(readFileSync(path.join(approvalDirectory, 'approval.json'))) !== decisionSha
      || byteSha(readFileSync(filename)) !== sha256) throw new Error('EXTENDED_APPROVAL_INVALIDATED')
  }
  authorize()
  const credential = () => {
    const value = common.winPsJson("[Console]::WriteLine((ConvertTo-Json -InputObject ([Environment]::GetEnvironmentVariable('MINICODE_SUPERVISOR_API_KEY','User')) -Compress))")
    if (typeof value !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(value)) throw new Error('EXTENDED_CREDENTIAL_UNAVAILABLE')
    return value
  }
  const result = await collectFixedDiagnosisRows({ sha256, output, authorize,
    credential }, pending, undefined, inherited.length)
  await verifyFixedDiagnosisCollection({ sha256, output }, pending, inherited.length)
  console.log(JSON.stringify({ status: result.status, attempts: result.dispatchAttempts, responses: result.httpResponses, unknown: result.unknownOutcomes }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => {
    const code = /^[A-Z][A-Z0-9_]+$/.test(error?.message ?? '') ? error.message : 'EXTENDED_EXECUTION_STOPPED'
    console.error(JSON.stringify({ status: 'BLOCKED', code, automaticRetries: 0 }))
    process.exitCode = 1
  })
}
