import { createHash } from 'node:crypto'
import { readFile, lstat, realpath, readdir } from 'node:fs/promises'
import path from 'node:path'
import { inspectTokenBudgetJournal } from '../multi-agent/trial-token-budget.js'
import type { ExtendedExperimentResults, WorkbenchEvidenceView, WorkbenchExperimentProgress, WorkbenchRunProgress } from './workbench-contract.js'

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const clean = (value: unknown, size = 180) => typeof value === 'string' && !/\b(?:bearer\s+|sk-|ghp_|eyJ)|-----BEGIN .*PRIVATE KEY-----|(?:api.?key|password|secret)\s*[:=]/i.test(value)
  ? value.slice(0, size) : ''
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

async function bytes(filename: string, expected?: string) {
  const first = await lstat(filename)
  if (!first.isFile() || first.nlink !== 1 || first.size > 2 * 1024 * 1024 || await realpath(filename) !== filename) throw new Error('WORKBENCH_EVIDENCE_FILE_REJECTED')
  const raw = await readFile(filename), after = await lstat(filename)
  if (raw.length !== first.size || after.ino !== first.ino || after.mtimeMs !== first.mtimeMs || after.ctimeMs !== first.ctimeMs
    || expected !== undefined && (!/^[a-f0-9]{64}$/.test(expected) || expected !== sha(raw))) throw new Error('WORKBENCH_EVIDENCE_PIN_REJECTED')
  return raw
}
const read = async (filename: string, expected?: string) => JSON.parse((await bytes(filename, expected)).toString('utf8'))

const extendedDirectory = (outputs: string) => path.join(outputs, 'causetrail-final-product-experiments-20261127-01', 'E2_EXTENDED_RECOVERY_20261127')
const extendedPlanSha256 = 'beba65806b8617c6a134c3f2f301c1bcc5e9470999c69fcc854272eec6b28b40'
const extendedResultsSha256 = '3b900733ecb5a2978b8b05e45b7ffd15d9a02bc242102de96eb41ce073e8b84f'
const experimentStates = new Set(['VALIDATED', 'RESPONSE_REJECTED', 'RESPONSE_SECRET_REJECTED', 'SEND_OUTCOME_UNKNOWN', 'TRANSPORT_FAILED'])
const eventCode = (value: unknown) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,180}$/.test(value) ? value : ''

export async function readExtendedExperimentResults(outputs: string): Promise<ExtendedExperimentResults | null> {
  return read(path.join(extendedDirectory(outputs), 'FINAL_WEB_RESULTS.json'), extendedResultsSha256).catch(() => null)
}

export async function readExtendedExperimentProgress(outputs: string): Promise<WorkbenchExperimentProgress | null> {
  const scored = await readExtendedExperimentResults(outputs)
  const directory = extendedDirectory(outputs)
  const plan = await read(path.join(directory, 'EXTENDED_POST_PLAN.json'), extendedPlanSha256).catch(() => null)
  if (!plan) return null
  const carriedAttempts = plan.review.priorRequestsReused + plan.prior.attempted
  if (scored) {
    const { slots, attempts, complete, unknown, reportedTokens, unknownUsage, latencyMs } = scored.totals
    return { state: 'SCORED', slots, attempts, complete, unknown, reportedTokens, unknownUsage, latencyMs, carriedAttempts, last: scored.last }
  }
  const evidence = path.join(directory, 'diagnosis-evidence')
  const progress: WorkbenchExperimentProgress = { state: 'COLLECTING', slots: plan.rows.length + plan.review.priorRequestsReused,
    attempts: carriedAttempts, complete: 0, unknown: 0, reportedTokens: 0, unknownUsage: 0, latencyMs: 0, carriedAttempts, last: null }
  const terminal = await read(path.join(evidence, 'collected.json'), '666da1c8495827d422a54968ce5bc900b10b6f24fd862570071a20d1d4ae1ad8').catch(() => null)
  const apply = (sample: string, arm: string, result: Record<string, any> | null) => {
    progress.attempts++
    progress.complete += Number(typeof result?.rawSha256 === 'string' && /^[a-f0-9]{64}$/.test(result.rawSha256))
    progress.unknown += Number(result?.status === 'SEND_OUTCOME_UNKNOWN')
    const tokens = number(result?.usage?.totalTokens)
    progress.reportedTokens += tokens ?? 0
    progress.unknownUsage += Number(tokens === null)
    progress.latencyMs += number(result?.durationMs) ?? 0
    progress.last = { sample, arm, status: result && experimentStates.has(result.status) ? result.status : 'DISPATCH_RECORDED' }
  }
  if (terminal?.planSha256 === extendedPlanSha256) {
    progress.state = 'COLLECTED'
    for (const result of terminal.results) apply(result.sample, result.arm, result)
    return progress
  }
  for (const row of plan.rows.slice(plan.prior.attempted)) {
    const root = path.join(evidence, row.sample + '-' + row.arm.toLowerCase())
    const dispatch = await read(path.join(root, 'dispatch.json')).catch(() => null)
    if (dispatch?.sample !== row.sample || dispatch?.arm !== row.arm || dispatch?.bodySha256 !== row.bodySha256 || dispatch?.sends !== 1) continue
    const result = await read(path.join(root, 'result.json')).catch(() => null)
    apply(row.sample, row.arm, result?.sample === row.sample && result.arm === row.arm && result.sends === 1 ? result : null)
  }
  return progress
}

export async function readWorkbenchRunProgress(local: string, runId: string): Promise<WorkbenchRunProgress | null> {
  if (!identifier(runId)) return null
  try {
    const raw = (await bytes(path.join(local, 'CauseTrail', 'runs', runId, 'run-budget-v2.jsonl'))).toString('utf8')
    const taskId = JSON.parse(raw.split('\n', 1)[0]).state?.taskId
    if (!identifier(taskId) && taskId !== 'CAUSETRAIL_USER_PROXY_' + runId) return null
    const { state } = inspectTokenBudgetJournal(raw, taskId, runId)
    const requests = state.requests.filter(row => row.dispatched)
    return { runId, state: eventCode(state.status), elapsedMs: state.totalWallClockDurationMs,
      sends: requests.length, reportedTokens: requests.reduce((total, row) => total + (row.usage?.totalTokens ?? 0), 0),
      unknownUsage: requests.filter(row => !row.usage).length,
      roles: requests.slice(-12).map(row => ({ role: row.role, status: eventCode(row.status), usage: eventCode(row.usageStatus) })),
      operations: state.operations.slice(-16).map(row => ({ kind: eventCode(row.kind), status: eventCode(row.status) })),
    }
  } catch { return null }
}

export async function readWorkbenchEvidence(outputs: string, local: string): Promise<WorkbenchEvidenceView> {
  const artifacts = path.join(outputs, 'causetrail-final-product-experiments-20261127-01', 'E2_FINAL_E3_T0')
  const repair = await read(path.join(artifacts, 'E3_REPAIR_EVIDENCE.json'), '99dd8cb956a7933edf33aeb3f2fdd5b58b5c870c2e3c575feb1caa8ae1bfcba5').catch(() => null)
  const e2 = await read(path.join(artifacts, 'E2_FINAL_SCORED.json'), 'f8c5aa5efe4cefb6fec57720c451a3667611e22cc887175cc1d9b9dd0632be37').catch(() => null)
  const runs: WorkbenchEvidenceView['runs'] = []
  const folders = (await readdir(outputs, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^causetrail-p2-3-final-[a-z0-9-]+$/.test(entry.name))
    .map(entry => entry.name).sort().slice(-80)
  for (const name of folders) {
    try {
      const directory = path.join(outputs, name)
      const index = await bytes(path.join(directory, 'grant-request', 'REQUEST_INDEX.json'))
      const request = JSON.parse(index.toString('utf8'))
      if (!identifier(request.runId)) continue
      const readbackPath = path.join(directory, 'owner-workflow-evidence', 'RUN_READBACK.json')
      const terminalPath = path.join(directory, 'owner-one-click-evidence')
      const terminal = await read(path.join(terminalPath, 'terminal.PASS.json')).catch(() => read(path.join(terminalPath, 'terminal.BLOCKED.json')))
      if (terminal.runId !== request.runId || terminal.attemptId !== request.attemptId || terminal.requestSha256 !== sha(index)
        || terminal.readback?.path !== readbackPath || !terminal.readback?.sha256) continue
      const result = await read(readbackPath, terminal.readback.sha256)
      if (result.runId !== request.runId || result.attemptId !== request.attemptId || result.status !== terminal.state
        || !['PASS', 'BLOCKED'].includes(result.status) || result.status === 'PASS' && result.formalAcceptance !== 'PASS') continue
      const controllerPath = path.join(local, 'CauseTrail', 'runs', request.runId, 'controller-result.json')
      const failedRepair = repair?.parentRunId === request.runId
      const controllerPin = failedRepair ? repair.evidence.find((item: { path: string }) => item.path === controllerPath) : result.controller
      const controller = controllerPin?.path === controllerPath ? (await read(controllerPath, controllerPin.sha256)).result : null
      const trusted = controller?.approval?.validation?.trustedTestExecution?.dockerJoint
      const config = await read(path.join(directory, 'HANDOFF_INPUTS.json'))
      const successor = config.repair?.sha256 === '99dd8cb956a7933edf33aeb3f2fdd5b58b5c870c2e3c575feb1caa8ae1bfcba5'
      const candidateFiles = Array.isArray(controller?.artifacts) ? controller.artifacts.filter((item: { kind: string }) => item.kind === 'FILE_CHANGE')
        .slice(0, 16).map((item: { path: string; diff?: string }) => ({ path: clean(item.path), diff: clean(item.diff, 8192) })) : []
      const tools = Array.isArray(controller?.artifacts) ? controller.artifacts.slice(0, 24).flatMap((item: Record<string, unknown>) =>
        item.kind === 'FILE_CHANGE' || item.kind === 'TEST_COMMAND' ? [{ kind: item.kind === 'FILE_CHANGE' ? 'WRITE_FILE' : 'DEVELOPMENT_CHECK',
          file: clean(item.path), startedAt: clean(item.startedAt), endedAt: clean(item.endedAt), exit: number(item.exitCode) }] : []) : []
      const containers: number[] = Array.isArray(result.linux?.requests) ? result.linux.requests.slice(0, 24)
        .map((item: { containerExitCode: number }) => item.containerExitCode) : []
      if (failedRepair && !containers.length) {
        const journalPath = path.join(directory, 'attempt-evidence', 'linux', 'docker-events.jsonl')
        const journal = repair.evidence.find((item: { path: string }) => item.path === journalPath)
        if (journal) for (const line of (await bytes(journalPath, journal.sha256)).toString('utf8').trim().split(/\r?\n/)) {
          const event = JSON.parse(JSON.parse(line).payloadJson)
          if (event.kind === 'REQUEST_COMPLETE' && event.proof?.runId === request.runId && Number.isInteger(event.proof?.containerExitCode)) {
            containers.push(event.proof.containerExitCode)
          }
        }
      }
      const roles = result.roles ?? controller?.providerAccounting?.runMetrics?.roles ?? {}
      const stages: string[] = Array.isArray(controller?.events) ? controller.events
        .map((item: { kind: string }) => eventCode(item.kind))
        .filter((kind: string) => /^(?:SUPERVISOR_|EXECUTOR_|CANDIDATE_|TRIAL_STEP_|TASK_COMPLETED)/.test(kind)).slice(0, 24) : []
      runs.push({ runId: request.runId, attemptId: request.attemptId, label: failedRepair ? 'E3 · 首次 Coding' : successor ? 'E3 · 证据驱动修复' :
        request.runId === '6d1156deb77042919b46c6775321a294' ? 'E1 · 联合执行' : '受控任务',
        status: result.status, formalAcceptance: clean(result.formalAcceptance), endedAt: clean(terminal.at),
        checkpoint: clean(result.checkpoint ?? controller?.approval?.checkpoint), coordinator: clean(result.coordinator ?? controller?.coordinatorStatus),
        tokens: number(result.totalTokens ?? result.reportedTokens), checks: number(trusted?.checks),
        changes: candidateFiles, containers, tools,
        roles: (['SUPERVISOR', 'EXECUTOR'] as const).flatMap(role => roles[role] ? [{ role, model: clean(roles[role].model),
          sends: number(roles[role].physicalSends), tokens: number(roles[role].totalTokens), durationMs: number(roles[role].durationMs) }] : []),
        stages, validation: trusted ? { compile: number(trusted.compile?.channelExitCode) === 0 ? 'COMPILE_EXIT_0' : '',
          behavior: eventCode(controller.approval.validation.acceptance),
          exit: number(controller.approval.validation.trustedTestExecution.exitCode) } : null,
        diagnosis: failedRepair || successor ? clean(repair?.review.firstReproducedError, 550) : '',
        reason: failedRepair ? clean(repair.review.firstReproducedError) : clean(result.controllerReason),
        evidenceSha256: terminal.readback.sha256 })
    } catch { /* A missing or changed archive cannot produce a verified result. */ }
  }
  const arms = (['A', 'B', 'C'] as const).flatMap(arm => {
    const rows = (e2?.cohorts ?? []).filter((row: { arm: string }) => row.arm === arm)
    if (!rows.length) return []
    const sum = (key: string) => rows.reduce((total: number, row: Record<string, number>) => total + (number(row[key]) ?? 0), 0)
    return [{ arm, cases: sum('cases'), matched: sum('rootMatches'), citationMatches: sum('supportedCitations'), citations: sum('citations'),
      tokens: sum('tokensReported'), unknown: sum('unknownOutcomes') }]
  })
  return { runs: runs.sort((a, b) => b.endedAt.localeCompare(a.endedAt)).slice(0, 20), arms }
}
