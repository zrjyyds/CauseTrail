import { createHash } from 'node:crypto'
import { open, lstat, realpath, readdir } from 'node:fs/promises'
import path from 'node:path'
import { stages, type DiagnosticFinding, type EvidenceView, type TaskDetail, type TaskList, type ViewStatus } from './contracts.js'
import { diagnoseTask } from './diagnostics.js'
import { loadStreamingHistory } from './streaming-history.js'
import { loadCapturedRun } from './capture-view.js'
import { defaultDiagnosisResults, loadSupervisorDiagnoses } from './supervisor-diagnosis-view.js'
import { loadPreparedDiagnosis } from './prepared-diagnosis-view.js'
import { loadShadowDiagnosis } from './shadow-diagnosis-view.js'
import { projectFormalRunReport } from './formal-run-metrics.js'

type Json = Record<string, any>
const record = (value: unknown): Json => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const code = (value: unknown): string => typeof value === 'string' && /^[a-zA-Z0-9_.:/ -]{1,180}$/.test(value) && !/(bearer|password|secret|api.?key|token=|\bsk-|ghp_|eyJ)/i.test(value) ? value : 'UNKNOWN'
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? value : 'NOT_VERIFIED'
const time = (value: unknown) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const flag = (value: unknown) => typeof value === 'boolean' ? value : null
const opaque = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

export class HistoryStore {
  constructor(readonly outputsRoot: string, readonly windowsControllerRoot: string, readonly diagnosisResultsRoot = defaultDiagnosisResults(outputsRoot)) {}

  async read(root: string, relative: string): Promise<Json> {
    return record(JSON.parse(await this.readText(root, relative)))
  }

  async readText(root: string, relative: string): Promise<string> {
    const absolute = path.resolve(root, relative)
    const base = await realpath(root)
    const parts = path.relative(root, absolute).split(path.sep)
    if (parts.some(part => !part || part === '..') || path.isAbsolute(path.relative(root, absolute))) throw new Error('EVIDENCE_PATH_REJECTED')
    let current = path.resolve(root)
    if ((await lstat(current)).isSymbolicLink()) throw new Error('EVIDENCE_LINK_REJECTED')
    for (const part of parts) {
      current = path.join(current, part)
      if ((await lstat(current)).isSymbolicLink()) throw new Error('EVIDENCE_LINK_REJECTED')
    }
    const resolved = await realpath(absolute)
    const local = path.relative(base, resolved)
    if (local.startsWith('..') || path.isAbsolute(local)) throw new Error('EVIDENCE_PATH_REJECTED')
    const handle = await open(absolute, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('EVIDENCE_SIZE_REJECTED')
      const buffer = Buffer.alloc(stat.size + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead !== stat.size) throw new Error('EVIDENCE_CHANGED_DURING_READ')
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally { await handle.close() }
  }

  async load(): Promise<{ list: TaskList; details: TaskDetail[] }> {
    const details: TaskDetail[] = []
    const notices: string[] = []
    const directories = async (root: string) => {
      try {
        if ((await lstat(root)).isSymbolicLink()) throw new Error('LINK')
        const entries = await readdir(root, { withFileTypes: true })
        if (entries.length > 1024) notices.push('CATALOG_LIMIT_REACHED')
        return entries.slice(0, 1024).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name).sort()
      } catch { notices.push('HISTORY_ROOT_UNAVAILABLE'); return [] }
    }
    for (const name of await directories(this.outputsRoot)) {
      if (/^formal-live-[a-f0-9]{32}$/.test(name)) {
        const reference = name + '/run-report-' + name.slice('formal-live-'.length) + '.json'
        try { details.push(projectFormalRunReport(await this.read(this.outputsRoot, reference), reference)) }
        catch { notices.push('FORMAL_RUN_METRICS_UNAVAILABLE_OR_UNSAFE') }
      }
      if (/^causetrail-diagnostic-run-[a-f0-9]{32}$/.test(name)) {
        try { details.push(await loadCapturedRun(this, name)) }
        catch { notices.push('CAPTURE_UNAVAILABLE_OR_UNSAFE') }
      }
      if (/^causetrail-first-streaming-failure-[a-f0-9]{32}$/.test(name)) {
        try { details.push(await loadStreamingHistory(this, name)) }
        catch { notices.push('STREAMING_INCIDENT_UNAVAILABLE_OR_UNSAFE') }
      }
      if (!/^real-model-coding-trial-v1-live-[a-f0-9]{32}$/.test(name)) continue
      try {
        const task = await this.read(this.outputsRoot, `${name}/trial/task.json`)
        const result = await this.read(this.outputsRoot, `${name}/trial/same-process-result.json`)
        details.push(this.live(name, task, result))
      } catch { notices.push('LIVE_RECORD_UNAVAILABLE_OR_UNSAFE') }
    }
    for (const name of await directories(this.windowsControllerRoot)) {
      if (!/^worker-e2e-[a-f0-9]{32}$/.test(name)) continue
      try {
        const detail = this.windows(name, await this.read(this.windowsControllerRoot, `${name}/execution.json`))
        details.push(detail)
        for (const role of ['worker', 'controller']) {
          try {
            const process = await this.read(this.windowsControllerRoot, `${name}/${role}-process-EXIT_CHECK_LOGS_SAVED.json`)
            if (process.taskId !== detail.summary.taskId || process.runId !== detail.summary.runId) throw new Error('PROCESS_BINDING_MISMATCH')
            detail.evidence.push({ id: `${role}-process`, label: `${role} · 进程退出记录`, sourceReference: `windows-controller/${name}/${role}-process-EXIT_CHECK_LOGS_SAVED.json`, level: 'RAW_RECORD', fields: {
              pid: count(process.pid), started: flag(process.started), terminated: flag(process.terminated), exitCode: count(process.exitCode),
              taskId: code(process.taskId), runId: code(process.runId), requestId: code(process.requestId), exitPhase: code(process.exitPhase), lastDiagnosticPhase: code(process.lastDiagnosticPhase),
            } })
          } catch { notices.push('PROCESS_EXIT_RECORD_UNAVAILABLE_OR_UNBOUND') }
        }
      }
      catch { notices.push('WINDOWS_RECORD_UNAVAILABLE_OR_UNSAFE') }
    }
    const archiveReference = 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a/WINDOWS_VALIDATOR_ACCEPTANCE_READ_ONLY_AUDIT.json'
    try {
      const archive = await this.read(this.outputsRoot, archiveReference)
      for (const entry of (Array.isArray(archive.runs) ? archive.runs : []).slice(0, 20)) {
        const binding = record(entry.binding)
        const detail = details.find(value => value.summary.executionMode !== 'LIVE_TEST_ONLY' && value.summary.taskId === binding.taskId && value.summary.runId === binding.runId)
        if (!detail) continue
        const file = record(entry.fileChange), test = record(entry.nodeTest)
        this.addArtifacts(detail, [
          { ...file, binding, kind: 'FILE_CHANGE', before: { sha256: file.beforeSha256 }, after: { sha256: file.afterSha256 } },
          { ...test, binding, kind: 'TEST_COMMAND' },
        ], archiveReference, 'ARCHIVED_REPORT')
      }
    } catch { notices.push('WINDOWS_SAFE_ARCHIVE_UNAVAILABLE') }
    const secondFailure = details.find(detail => detail.summary.runId === 'windows-validator-run-64468baf-0429-4800-9929-3b0e4410c44a')
    if (secondFailure) {
      const reference = 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a/second-failure-analysis.json'
      try {
        const analysis = await this.read(this.outputsRoot, reference)
        const binding = record(analysis.binding)
        const report = await this.readText(this.outputsRoot, 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a/MINICODE_WINDOWS_VALIDATOR_PREVENTIVE_FIX_REPORT.md')
        const dispatch = Array.isArray(analysis.controllerEvents) ? analysis.controllerEvents.find((event: Json) => event.phase === 'DISPATCH_ERROR' && event.operation === 'RESULT' && event.errorCode === 'WINDOWS_VALIDATOR_RESULT_REJECTED' && event.taskId === binding.taskId && event.runId === binding.runId && event.requestId === binding.requestId) : undefined
        if (binding.taskId === secondFailure.summary.taskId && binding.runId === secondFailure.summary.runId
          && dispatch && report.includes('scope.command.program === process.execPath') && report.includes('HIGH')
          && typeof analysis.signedHostProgram === 'string' && typeof analysis.actualWorkerProgram === 'string'
          && analysis.signedHostProgram !== analysis.actualWorkerProgram) {
          secondFailure.evidence.push({ id: 'path-analysis', label: '第二次失败路径分析（归档）', sourceReference: reference, level: 'ARCHIVED_REPORT', fields: {
            taskId: code(binding.taskId), runId: code(binding.runId), planDigest: digest(binding.planDigest),
            requestId: code(binding.requestId),
            differentProgramPaths: true, originalWorkerReason: 'NOT_VERIFIED: original reason redacted',
            source: 'coding-authorization-v2.ts / scopeSchema', firstDispatchError: code(dispatch.errorCode),
            workerExitCode: count(record(analysis.workerExit).exitCode), controllerExitCode: count(record(analysis.controllerExit).exitCode),
          } })
          secondFailure.evidence.push({ id: 'repair-review', label: '事后源码复盘与离线修复回归（非本轮执行）',
            sourceReference: 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a/MINICODE_WINDOWS_VALIDATOR_PREVENTIVE_FIX_REPORT.md', level: 'ARCHIVED_REPORT',
            fields: { taskId: code(binding.taskId), runId: code(binding.runId), method: 'ARCHIVED_SOURCE_REVIEW',
              repair: 'Unified frozen runtime Node path', regression: report.includes('53/53 PASS') ? 'ARCHIVED_53_OF_53_PASS' : 'NOT_VERIFIED' } })
          this.addArtifacts(secondFailure, (Array.isArray(analysis.hostArtifacts) ? analysis.hostArtifacts : []).map((artifact: Json) => ({ ...artifact, binding })), reference, 'ARCHIVED_REPORT')
          secondFailure.findings = [{ taskId: secondFailure.summary.taskId, runId: secondFailure.summary.runId,
            symptom: 'RESULT 客户端 EOF；Worker / Controller 非零退出', firstObservedFailure: 'WINDOWS_VALIDATOR_RESULT_REJECTED（Controller dispatch）',
            rootCause: 'Controller 与 Worker 的 Node 路径不一致，违反 scope.command.program === process.execPath。具体 Worker 原始 reason 未保留；根因依据归档源码分析及离线复现，不是 EOF 本身。',
            rootCauseConfidence: 'HIGH', evidenceReferences: ['execution', 'path-analysis'], affectedComponent: 'Windows Worker / Controller launch binding',
            suggestedAction: '使用同一冻结 runtime Node；保留身份、签名和 Validator 校验。历史修复已完成，不在 Web 执行。',
            verificationStatus: 'DOCUMENTED_ANALYSIS', repairedOutcome: 'NOT_VERIFIED：请参阅后续独立任务及验收报告；不将原失败任务改为成功。' }]
          try {
            const accepted = await this.readText(this.outputsRoot, 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a/MINICODE_WINDOWS_INDEPENDENT_VALIDATOR_E2E_ACCEPTANCE_REPORT.md')
            if (accepted.includes('WINDOWS_INDEPENDENT_VALIDATOR_E2E = PASS_WINDOWS_E2E') && accepted.includes('WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE')) {
              secondFailure.findings[0].repairedOutcome = '归档报告：后续独立任务 PASS_WINDOWS_E2E / OFFLINE_TEST_ONLY；不是原失败任务重放成功。'
              secondFailure.evidence.push({ id: 'repair-acceptance', label: '后续验收报告结论（非当前任务）', sourceReference: 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a/MINICODE_WINDOWS_INDEPENDENT_VALIDATOR_E2E_ACCEPTANCE_REPORT.md', level: 'ARCHIVED_REPORT', fields: { grade: 'PASS_WINDOWS_E2E', mode: 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE' } })
              secondFailure.findings[0].evidenceReferences.push('repair-acceptance')
            }
          } catch { notices.push('REPAIR_ACCEPTANCE_UNAVAILABLE') }
        }
      } catch { notices.push('DIAGNOSTIC_ANALYSIS_UNAVAILABLE') }
      secondFailure.diagnostic = diagnoseTask(secondFailure, 'WINDOWS_VALIDATOR')
    }
    await loadSupervisorDiagnoses(this, details, this.diagnosisResultsRoot)
    await loadPreparedDiagnosis(this, details, this.diagnosisResultsRoot)
    await loadShadowDiagnosis(this, details, this.diagnosisResultsRoot)
    details.sort((left, right) => (right.summary.startedAt ?? '').localeCompare(left.summary.startedAt ?? '') || left.summary.id.localeCompare(right.summary.id))
    return { list: { schemaVersion: 1, tasks: details.map(detail => detail.summary), notices: [...new Set(notices)], streaming: 'SNAPSHOT_POLLING_ONLY' }, details }
  }

  private detail(name: string, taskId: unknown, runId: unknown, mode: TaskDetail['summary']['executionMode'], status: ViewStatus, evidence: EvidenceView[], statuses: ViewStatus[], finding?: DiagnosticFinding): TaskDetail {
    const summary: TaskDetail['summary'] = { id: opaque(name), taskId: code(taskId), runId: code(runId),
      taskName: mode === 'LIVE_TEST_ONLY' ? 'TTLCache · 真实双模型开发' : mode === 'UNKNOWN' ? '历史试运行 · 模式未证实' : 'Windows · 独立 Validator',
      objective: mode === 'LIVE_TEST_ONLY' ? '受控 LIVE 编码与候选审批' : mode === 'UNKNOWN' ? 'NOT_VERIFIED' : '真实 Windows 隔离 / 离线固定计算器夹具',
      executionMode: mode, status, startedAt: null, endedAt: null, evidenceStatus: 'RAW_RECORD', models: [] }
    return { summary, evidence, findings: finding ? [finding] : [], events: stages.map((stage, index) => ({
      eventId: `${summary.id}-${index}`, taskId: summary.taskId, runId: summary.runId, stage,
      eventType: 'ARCHIVED_STAGE_OBSERVATION', timestamp: null, status: statuses[index], parentEventId: null,
      sourceReference: evidence[0].sourceReference, evidenceReference: evidence[0].id,
      failureCode: statuses[index] === 'FAILED' ? finding?.firstObservedFailure ?? 'NOT_VERIFIED' : null,
      evidenceLevel: statuses[index] === 'NOT_VERIFIED' || statuses[index] === 'NOT_APPLICABLE' ? 'NOT_VERIFIED' : 'RAW_RECORD',
    })) }
  }

  private windows(name: string, data: Json): TaskDetail {
    const completion = record(data.completion), approval = record(completion.approval), control = record(approval.controlResult)
    const validation = record(approval.validation), host = record(data.hostState), token = record(data.workerToken)
    const fail = code(completion.reason)
    const completed = code(data.taskId) !== 'UNKNOWN' && code(data.runId) !== 'UNKNOWN' && completion.status === 'TASK_COMPLETED'
      && data.coordinator === 'completed' && data.domain === 'COMPLETED' && validation.acceptance === 'VALIDATOR_ACCEPTED'
      && approval.checkpoint === 'CHECKPOINT_APPROVED' && control.checkpointApproved === true
    const status = completed ? 'PASS' : data.status === 'BLOCKED' || data.status === 'FAILURE_NEGATIVE_PASSED' ? 'BLOCKED' : completion.status === 'NOT_COMPLETED' ? 'FAILED' : 'NOT_VERIFIED'
    const fields = { taskId: code(data.taskId), runId: code(data.runId), completion: code(completion.status), reason: fail,
      coordinator: code(data.coordinator), domain: code(data.domain), scenarioAssertion: code(data.status), workerPid: count(token.pid), workerNonElevated: typeof token.elevated === 'boolean' ? !token.elevated : null,
      peerSidMatchesToken: typeof token.sid === 'string' && typeof data.authenticatedPeerSid === 'string' ? token.sid === data.authenticatedPeerSid : null,
      validation: code(validation.acceptance), checkpoint: code(approval.checkpoint), controlDecisionAccepted: flag(control.controlDecisionAccepted),
      hostMutations: count(host.mutations), hostExecutions: count(host.executions),
      wrongIdentityRejected: flag(data.wrongIdentityRejected), replayRejected: flag(data.replayRejected), crossTaskRejected: flag(data.crossTaskRejected),
      tamperRejectedByWorker: flag(data.tamperRejectedByWorker), validatorFailureFailClosed: flag(data.validatorFailureFailClosed),
      planDigest: digest(record(data.trustedResultBinding).planDigest), evidenceDigest: digest(record(data.trustedResultBinding).evidenceDigest),
      snapshotDigest: digest(record(data.trustedResultBinding).snapshotDigest), realModelRequests: count(data.realModelRequests) }
    const finding: DiagnosticFinding | undefined = status === 'FAILED' || status === 'BLOCKED' ? { taskId: code(data.taskId), runId: code(data.runId),
      symptom: '任务未完成，Checkpoint 未批准', firstObservedFailure: fail, rootCause: 'NOT_VERIFIED：仅显示执行记录中的失败原因，不由时间顺序推断根因。',
      rootCauseConfidence: 'UNKNOWN', evidenceReferences: ['execution'], affectedComponent: 'Windows Validator delivery',
      suggestedAction: '查看既有诊断与原始证据；此控制台不能重跑或授权任务。', verificationStatus: 'RECORDED_FAILURE', repairedOutcome: 'NOT_VERIFIED' } : undefined
    const mode = token.observedBy === 'OpenProcessToken_GetTokenInformation' && typeof token.sid === 'string'
      && typeof token.controllerSid === 'string' && token.sid !== token.controllerSid && token.elevated === false && data.realModelRequests === 0
      ? 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE' : 'UNKNOWN'
    return this.detail(name, data.taskId, data.runId, mode, status,
      [{ id: 'execution', label: '可信链执行摘要（字段投影，非重新验收）', sourceReference: `windows-controller/${name}/execution.json`, level: 'RAW_RECORD', fields }],
      ['NOT_APPLICABLE', 'NOT_APPLICABLE', host.mutations === 1 && host.executions === 1 ? 'PASS' : 'NOT_VERIFIED',
        validation.acceptance === 'VALIDATOR_ACCEPTED' ? 'PASS' : status === 'BLOCKED' ? 'BLOCKED' : status === 'FAILED' ? 'FAILED' : 'NOT_VERIFIED',
        approval.checkpoint === 'CHECKPOINT_APPROVED' && control.checkpointApproved === true ? 'PASS' : 'BLOCKED', completed ? 'PASS' : 'BLOCKED'], finding)
  }

  private live(name: string, task: Json, result: Json): TaskDetail {
    const provenance = record(result.provenance), accounting = record(result.providerAccounting), telemetry = record(accounting.failureTelemetry)
    const bound = provenance.taskId === task.taskId && provenance.runId === task.runId && code(task.taskId) !== 'UNKNOWN'
    const succeeded = result.status === 'TASK_COMPLETED' && bound && result.coordinatorStatus === 'completed'
      && record(result.approval).checkpoint === 'CHECKPOINT_APPROVED' && record(record(result.approval).validation).acceptance === 'VALIDATOR_ACCEPTED'
    const observedFailure = ['SUPERVISOR', 'EXECUTOR'].find(role => record(telemetry[role]).phase === 'FAILED')
    const status = succeeded ? 'PASS' : result.status === 'TASK_FAILED' || result.status === 'NOT_COMPLETED' && observedFailure ? 'FAILED' : 'NOT_VERIFIED'
    const events = Array.isArray(result.events) ? result.events : []
    const plan = record(record(events.find((event: Json) => event.kind === 'SUPERVISOR_PLANNING_OUTCOME')).detail)
    const approval = record(result.approval), validation = record(approval.validation)
    const evidence: EvidenceView[] = [{ id: 'result', label: 'LIVE 结果与来源绑定', sourceReference: `${name}/trial/same-process-result.json`, level: 'RAW_RECORD', fields: {
      taskId: code(task.taskId), runId: code(task.runId), status: code(result.status), provenanceBinding: bound,
      candidateSha256: digest(result.candidateSha256), planDigest: digest(provenance.planDigest),
      coordinator: code(result.coordinatorStatus), domain: code(result.domainStatus), planGenerated: flag(plan.planGenerated),
      validation: code(validation.acceptance), checkpoint: code(approval.checkpoint),
      hostMutations: count(record(result.hostState).mutations), hostExecutions: count(record(result.hostState).executions),
    } }]
    const mode = result.kind === 'LIVE' || provenance.kind === 'LIVE' || accounting.mode === 'EXPLICITLY_AUTHORIZED_LIVE' ? 'LIVE_TEST_ONLY' : 'UNKNOWN'
    const detail = this.detail(name, task.taskId, task.runId, mode, status, evidence,
      [bound && plan.successful === true && plan.stage === 'COMPLETE' ? 'PASS' : 'NOT_VERIFIED', bound && provenance.successful === true && provenance.complete === true ? 'PASS' : 'NOT_VERIFIED',
        bound && record(result.hostState).mutations === 1 && record(result.hostState).executions === 1 ? 'PASS' : 'NOT_VERIFIED',
        bound && validation.acceptance === 'VALIDATOR_ACCEPTED' ? 'PASS' : 'NOT_VERIFIED', bound && approval.checkpoint === 'CHECKPOINT_APPROVED' ? 'PASS' : 'NOT_VERIFIED',
        succeeded ? 'PASS' : 'NOT_VERIFIED'])
    for (const role of ['SUPERVISOR', 'EXECUTOR']) {
      const entry = record(telemetry[role]), usage = record(entry.usage)
      const endpoint = typeof entry.allowedEndpoint === 'string' ? entry.allowedEndpoint : ''
      const provider = endpoint === 'https://yunbay.xyz/v1/responses' ? 'Yunbay' : ['https://www.codex2api.com/v1/responses', 'https://www.codex2api.com/v1/chat/completions'].includes(endpoint) ? 'codex2api' : 'UNKNOWN'
      const protocol = provider === 'UNKNOWN' ? 'UNKNOWN' : endpoint.endsWith('/responses') ? 'openai-responses' : 'openai-chat-completions'
      detail.summary.models.push({ role, model: code(entry.modelId), provider })
      detail.evidence.push({ id: role.toLowerCase(), label: `${role} · ${protocol} 遥测`, sourceReference: evidence[0].sourceReference, level: 'RAW_RECORD', fields: {
        role, provider, protocol, endpoint: provider === 'UNKNOWN' ? 'UNKNOWN' : endpoint, model: code(entry.modelId), httpStatus: count(entry.httpStatus), phase: code(entry.phase), failurePhase: code(entry.failurePhase), failureCategory: code(entry.category), modelVerified: flag(entry.modelVerified),
        physicalAttempts: count(entry.physicalAttempts), durationMs: count(entry.durationMs), inputTokens: count(usage.inputTokens), outputTokens: count(usage.outputTokens),
        startedAt: time(entry.startedAt), endedAt: time(entry.endedAt),
      } })
      const event = detail.events[role === 'SUPERVISOR' ? 0 : 1]
      event.timestamp = time(entry.endedAt); event.evidenceReference = role.toLowerCase()
      if (entry.phase === 'FAILED') {
        event.status = 'FAILED'; event.evidenceLevel = 'RAW_RECORD'; event.failureCode = code(entry.category)
      }
    }
    detail.summary.startedAt = time(record(telemetry.SUPERVISOR).startedAt)
    if (observedFailure) {
      const entry = record(telemetry[observedFailure])
      detail.findings.push({ taskId: detail.summary.taskId, runId: detail.summary.runId,
        symptom: `${observedFailure} 请求失败；HTTP ${count(entry.httpStatus) ?? 'UNKNOWN'}`,
        firstObservedFailure: `${code(entry.failurePhase)} / ${code(entry.category)}`, rootCause: 'NOT_VERIFIED：HTTP 状态与失败阶段不能单独证明配置或远端根因。',
        rootCauseConfidence: 'UNKNOWN', evidenceReferences: [observedFailure.toLowerCase()], affectedComponent: observedFailure,
        suggestedAction: '参考原有专项诊断；Web 不连接服务商，不重试。', verificationStatus: 'RECORDED_FAILURE', repairedOutcome: 'NOT_VERIFIED' })
    }
    this.addArtifacts(detail, result.artifacts, evidence[0].sourceReference)
    return detail
  }

  private addArtifacts(detail: TaskDetail, artifacts: unknown, source: string, level: EvidenceView['level'] = 'RAW_RECORD') {
    if (!Array.isArray(artifacts)) return
    for (const artifact of artifacts.slice(0, 20)) {
      const data = record(artifact), binding = record(data.binding)
      if (binding.taskId !== detail.summary.taskId || binding.runId !== detail.summary.runId) continue
      const expectedPlan = detail.evidence[0].fields.planDigest
      if (expectedPlan && expectedPlan !== 'NOT_VERIFIED' && binding.planDigest !== expectedPlan) continue
      if (data.kind !== 'FILE_CHANGE' && data.kind !== 'TEST_COMMAND') continue
      if (typeof data.executionOutcome !== 'string' && typeof data.evidenceId !== 'string') continue
      const isTest = data.kind === 'TEST_COMMAND'
      const id = isTest ? 'node-test' : 'file-change'
      if (detail.evidence.some(value => value.id === id)) continue
      detail.evidence.push({ id, label: isTest ? '真实 Node 测试回执' : 'Trusted Host 文件修改回执', sourceReference: source, level, fields: {
        evidenceId: code(data.evidenceId), taskId: code(binding.taskId), runId: code(binding.runId), planDigest: digest(binding.planDigest),
        executionOutcome: code(data.executionOutcome), startedAt: time(data.startedAt), endedAt: time(data.endedAt),
        ...(isTest ? { exitCode: count(data.exitCode), timedOut: flag(data.timedOut), stdoutSha256: digest(data.stdoutSha256), stderrSha256: digest(data.stderrSha256), stdoutTruncated: flag(data.stdoutTruncated), stderrTruncated: flag(data.stderrTruncated) }
          : { beforeSha256: digest(record(data.before).sha256), afterSha256: digest(record(data.after).sha256) }),
      } })
    }
  }
}
