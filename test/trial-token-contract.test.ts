import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { tokenFixture } from './trial-token-budget-fixture.js'
import { formalLiveTask, formalLiveIdentity, FORMAL_FEE_AUTHORITY, assertFormalLiveBindings } from '../src/multi-agent/trial-formal-live.js'
import { parseTokenTrialGrant, FORMAL_TOKEN_LIMITS } from '../src/multi-agent/trial-token-contract.js'
import { parseBoundedTrialGrant } from '../src/multi-agent/trial-live-consent.js'
import { renderFormalPackage, readFormalReference } from '../scripts/prepare-causetrail-formal-live.js'
import { JOINT_CODE_FILES } from '../src/multi-agent/trial-joint-assets.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { projectFormalRunReport } from '../src/web/formal-run-metrics.js'

const runId = 'd34557e9dfbc4b7ca8488a43a6bc6b50'
const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex')
function tokenPackage() {
  const f = tokenFixture(), task = formalLiveTask(runId), identity = formalLiveIdentity(runId)
  Object.assign(f.grant, { limits: { ...FORMAL_TOKEN_LIMITS }, taskId: task.taskId, runId, taskDigest: sha256Canonical(task),
    authorityId: FORMAL_FEE_AUTHORITY, attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' } })
  f.grant.extensionAuthority.authorityId = FORMAL_FEE_AUTHORITY
  const assets = new Map(JOINT_CODE_FILES.map(file => [file, Buffer.from('OFFLINE_VIRTUAL_ASSET_MUST_NOT_EXECUTE:' + file)]))
  assets.set('runtime/ttl-runner.mjs', Buffer.from(createTTLRunner(pathToFileURL(path.join(identity.versionRoot, 'code/runtime/ttl-compiler.mjs')).href, true)))
  const contract = { layout: 'JOINT_CODE_V1', versionRoot: identity.versionRoot,
    files: [...assets].map(([file, bytes]) => ({ path: file, length: bytes.length, sha256: hash(bytes) })),
    inputs: [{ file: 'OFFLINE_NOT_BUILD_PROVENANCE', sha256: 'a'.repeat(64) }] }
  return { f, task, identity, options: { reference: readFormalReference(), output: path.join(tmpdir(), 'offline-token-v2-candidate'), runId, contract, assets, grant: f.grant } }
}

it('formal v2 generated candidate binds initial limits, public extension key and fresh Task; no billing dependency', () => {
  const sample = tokenPackage(), files = renderFormalPackage(sample.options)
  const joint = JSON.parse(files.get('authorization-request-final/code/joint-authorization.json')!.toString())
  assert.equal(joint.protocol, 'formal-joint-controller-v2'); assert.equal(joint.feeGrant.protocol, 'formal-joint-token-grant-v2')
  assert.deepEqual(joint.feeGrant.limits, FORMAL_TOKEN_LIMITS); assert.equal(joint.testOnly, undefined)
  assert.ok(!JSON.stringify(joint).match(/currency|maxCostNanos|inputPrice|billing/))
  assert.ok(![...files.keys()].some(file => file.includes('billing-')))
  const scope = JSON.parse(files.get('authorization-request-final/SCOPE.json')!.toString())
  assert.equal(scope.runtimeAuthorization.mode, 'TOKEN_V2'); assert.equal(scope.maximumPaidModelRequests, 0)
  assert.equal(scope.runtimeAuthorization.protectedPolicySupport, 'NOT_INSTALLED_NOT_VERIFIED')
  assert.throws(() => parseBoundedTrialGrant(sample.f.grant, sample.task))
  assert.throws(() => assertFormalLiveBindings(formalLiveTask(runId, null), sample.identity.versionRoot, sample.f.grant))
})

for (const fault of ['context', 'output', 'identity', 'model', 'usage format', 'price field', 'wrong key'] as const) it('token v2 pre-write contract rejects ' + fault, () => {
  const sample = tokenPackage(), grant = sample.f.grant
  if (fault === 'context') grant.roles.EXECUTOR.contextWindowTokens = 10
  if (fault === 'output') grant.roles.EXECUTOR.maxOutputTokens = 20000
  if (fault === 'identity') grant.taskId = 'TEST_ONLY_OTHER'
  if (fault === 'model') grant.roles.EXECUTOR.model = 'other'
  if (fault === 'usage format') (grant.roles.EXECUTOR as any).usageFormat = 'AUTO_GUESS'
  if (fault === 'price field') (grant as any).currency = 'USD'
  if (fault === 'wrong key') grant.extensionAuthority.publicKeySpki = 'NOT_A_KEY'
  assert.throws(() => parseTokenTrialGrant(grant, sample.task)); assert.throws(() => renderFormalPackage(sample.options))
})

it('WinPS5.1 parses generated token-v2 deployment/launcher source only; no module import or dispatch', { skip: process.platform !== 'win32' }, () => {
  const files = renderFormalPackage(tokenPackage().options)
  for (const file of ['maintenance-package/deploy-approved-joint-test-only.ps1', 'maintenance-package/launch-approved-deployment.ps1']) {
    const result = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){throw 'WINPS51_REQUIRED'}; $tokens=$null; $errors=$null; $null=[Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$tokens,[ref]$errors); if(@($errors).Count -ne 0){throw 'PARSE_FAILED'}; [Console]::Out.Write('PASS_WINPS51_PARSE_ONLY')"],
    { input: files.get(file), encoding: 'utf8', timeout: 10000, windowsHide: true })
    assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /PASS_WINPS51_PARSE_ONLY/)
  }
})

function reportFixture() {
  const f = tokenFixture(); f.request('one'); f.budget.uncertain('one', 'TIMED_OUT', 'TRIAL_TIMEOUT')
  const metrics = f.budget.snapshot(); metrics.runId = runId; metrics.requests.forEach(item => { item.runId = runId })
  return { protocol: 'formal-live-run-report-v2', taskId: metrics.taskId, runId, controllerStatus: 'BLOCKED', resourcesClosed: true, formalAcceptance: 'NOT_VERIFIED', metrics }
}
it('Web/CLI report projection recomputes bound events; unknown is not zero or PASS', () => {
  const report = reportFixture(); report.metrics.actualTokens = 99999; report.metrics.totalTokens = 0
  report.metrics.evidenceRef = path.win32.join('C:/Program Files/MiniCodeJointController', 'run-budget-v2.jsonl')
  report.metrics.firstError!.evidenceRef = report.metrics.evidenceRef + '#event-5'
  const view = projectFormalRunReport(report, 'OFFLINE_REPORT.json')
  assert.equal(view.summary.status, 'BLOCKED')
  assert.equal(view.evidence[0].fields.actualTokens, 0); assert.equal(view.evidence[0].fields.totalTokens, null)
  assert.equal(view.evidence[0].fields.unknownReservedTokens, 4100)
  assert.equal(view.evidence.find(item => item.id === 'role-SUPERVISOR')!.fields.totalTokens, null)
  assert.equal(view.evidence.find(item => item.id === 'role-SUPERVISOR')!.fields.inputTokens, null)
  assert.equal(view.evidence.find(item => item.id === 'role-SUPERVISOR')!.fields.outputTokens, null)
  assert.equal(view.evidence[0].fields.localEstimatedInputTokens, 2100)
  assert.ok(!JSON.stringify(view).match(/currency|maxCostNanos|inputPrice|billing/))
  report.metrics.requests.push(report.metrics.requests[0]); assert.throws(() => projectFormalRunReport(report, 'OFFLINE_REPORT.json'), /BINDING_REJECTED/)
})

it('sent failure without known or unknown Usage cannot become a zero-consumption report', () => {
  const report = reportFixture(); report.metrics.requests[0].usageStatus = 'PENDING'
  assert.throws(() => projectFormalRunReport(report, 'OFFLINE_REPORT.json'), /USAGE_REJECTED/)
})
