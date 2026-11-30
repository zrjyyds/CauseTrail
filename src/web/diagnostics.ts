import type { DiagnosticCase, DiagnosticCheck, DiagnosticStatus, ObservedEvent, TaskDetail } from './contracts.js'

export function diagnoseTask(detail: TaskDetail, kind: DiagnosticCase['kind'], observations: ObservedEvent[] = []): DiagnosticCase {
  const { taskId, runId } = detail.summary
  const checks: DiagnosticCheck[] = []
  const evidence = (id: string) => detail.evidence.find(item => item.id === id)
  const fields = (id: string) => evidence(id)?.fields ?? {}
  const add = (checkId: string, name: string, reason: string, method: string, expected: string, actual: string,
    status: DiagnosticStatus, references: string[], prerequisites: string[] = [], sourceKind: DiagnosticCheck['sourceKind'] = 'DETERMINISTIC') => {
    const blocked = prerequisites.some(id => checks.find(item => item.checkId === id)?.status !== 'PASS')
    checks.push({ checkId, ruleVersion: '1', name, reason, method, expected, actual: blocked ? '前置检查未通过，未执行此检查。' : actual,
      status: blocked ? 'NOT_RUN' : status, evidenceReferences: references.filter(id => !!evidence(id)), prerequisiteCheckIds: prerequisites, sourceKind,
      next: blocked ? '停止此分支，先补齐或纠正前置证据。' : status === 'INSUFFICIENT_EVIDENCE' ? '停止此项归因；其他独立分支仍可检查。'
        : status === 'FAIL' ? '记录拒绝边界；检查传播及根因证据，不直接推断责任方。' : status === 'NOT_RUN' ? '未执行此项；不计为检查失败。' : status === 'NOT_APPLICABLE' ? '跳过，不触发任何执行。' : '继续检查适用的独立证据。' })
  }
  const isSse = kind !== 'WINDOWS_VALIDATOR'
  const anchor = isSse ? fields('stream-summary') : fields('execution')
  const captured = isSse && anchor.captureSource === 'RESPONSES_PROVIDER_OBSERVER'
  const successful = captured && anchor.captureOutcome === 'SUCCEEDED' && anchor.integrity === 'COMPLETE' && anchor.identityBound === true
    && observations.some(event => anchor.runKind === 'CODING_TRIAL' ? event.eventType === 'TASK_COMPLETED' : event.phase === 'RESPONSE_VALIDATED') && !observations.some(event => event.code !== null)
  const identityKnown = !['UNKNOWN', 'NOT_VERIFIED', ''].includes(taskId) && !['UNKNOWN', 'NOT_VERIFIED', ''].includes(runId)
  const identity = identityKnown && anchor.taskId === taskId && anchor.runId === runId
    && (!isSse || anchor.identityBound === true)
  add('identity', '任务与证据绑定', '只诊断当前Task/Run，防止跨任务替换。', '比较快照、角色结果和每条日志的Task/Run/Request/Role。',
    '身份已记录且可用记录全部一致', identity ? 'Task/Run及可用请求记录一致' : '身份缺失或不一致', identity ? 'PASS'
      : !identityKnown || anchor.taskId == null || anchor.runId == null || isSse && typeof anchor.identityBound !== 'boolean' ? 'INSUFFICIENT_EVIDENCE' : 'FAIL',
    [isSse ? 'stream-summary' : 'execution'])
  let firstFailure = 'NOT_VERIFIED'
  let verifiedRoot = false
  let rootCause = '已定位拒绝位置，但尚不能确认具体根因。'
  const missing: string[] = []
  if (isSse && captured && anchor.runKind === 'CODING_TRIAL') {
    for (const [checkId, stage, label] of [['plan', 'PLAN', '规划验收'], ['candidate', 'CANDIDATE', '候选验收']] as const) {
      const events = observations.filter(event => event.stage === stage)
      const rejected = events.find(event => event.code !== null)
      const accepted = events.some(event => event.eventType === (stage === 'PLAN' ? 'SUPERVISOR_PLAN_VALIDATED' : 'CANDIDATE_REVIEW_WAITING'))
      add(checkId, label, '按实际Coding运行选择业务检查；模型响应完成不等于业务接受。', '核对现有运行器发出的结构化阶段事件，不重新解析未保存的模型正文。',
        '运行器明确记录该阶段接受', rejected ? String(rejected.code) : accepted ? '已观察到阶段接受事件' : '未观察到阶段执行或接受证据',
        rejected ? 'FAIL' : accepted ? 'PASS' : events.length ? 'INSUFFICIENT_EVIDENCE' : 'NOT_RUN', ['supervisor-journal', 'executor-journal'], ['identity'])
    }
    add('terminal', 'Responses SSE专项', '原Coding任务可能使用非流式Responses；不擅自要求SSE完成事件。', '按运行类型选择规则。', '仅适用于Streaming兼容性试验', '当前使用Coding阶段规则。', 'NOT_APPLICABLE', [])
    add('capture-integrity', '快照完整性', '诊断不是可信回执。', '检查日志与快照绑定、截断和写入状态。', '捕获完整', String(anchor.integrity),
      anchor.integrity === 'COMPLETE' ? 'PASS' : 'INSUFFICIENT_EVIDENCE', ['stream-summary'], ['identity'])
    add('run-outcome', 'Coding运行收尾', '运行结果与Validator/Checkpoint判定分开。', '仅展示原调用方收尾结果，不签发完成授权。', '原运行器正常收尾', String(anchor.captureOutcome),
      successful ? 'PASS' : anchor.captureOutcome === 'FAILED' ? 'FAIL' : 'INSUFFICIENT_EVIDENCE', ['stream-summary'], ['identity'])
    add('attribution', '根因证据充分性', '业务拒绝不代表模型或Harness责任已确认。', '需要独立对照输入/输出及验证结果。', '有充分归因证据', '未投影完整敏感输入，保持责任未验证。', successful ? 'NOT_APPLICABLE' : 'INSUFFICIENT_EVIDENCE', ['stream-summary'], ['identity'])
    if (identity && typeof anchor.firstObservedFailure === 'string') firstFailure = anchor.firstObservedFailure
    missing.push('匹配失败阶段的安全输入/输出对照；独立可信验收结果不能由普通诊断推定。')
  } else if (isSse) {
    const supervisor = fields('supervisor-stream'), executor = fields('executor-stream')
    const available = supervisor.journalAvailable === true
    add('transport', 'Supervisor连接与增量', '区分未连接与已收到输出。', '检查角色HTTP状态、Content-Type及日志中的有效delta观察。',
      'HTTP200、SSE且至少1次有效增量', `HTTP=${supervisor.httpStatus ?? 'NOT_VERIFIED'} / SSE=${supervisor.sseContentType ?? 'NOT_VERIFIED'} / delta=${supervisor.deltaCount ?? 'NOT_VERIFIED'}`,
      !available || supervisor.httpStatus == null || supervisor.sseContentType == null ? 'INSUFFICIENT_EVIDENCE' : supervisor.httpStatus === 200 && supervisor.sseContentType === true && Number(supervisor.deltaCount) > 0 ? 'PASS' : 'FAIL', ['supervisor-stream', 'supervisor-journal'], ['identity'])
    add('terminal', 'Responses完成事件预检', '输出项结束不代表整个响应完成。', '只统计日志明确记录的response.completed，不从EOF或delta推断。',
      '恰好1次response.completed', `completed=${supervisor.completedCount ?? 'NOT_VERIFIED'}`,
      !available ? 'INSUFFICIENT_EVIDENCE' : supervisor.completedCount === 1 ? 'PASS' : 'FAIL', ['supervisor-journal'], ['identity'])
    const outputShape = supervisor.outputShape
    const arrayStatus: DiagnosticStatus = outputShape === 'ARRAY'
      ? typeof supervisor.outputCount === 'number' ? supervisor.outputCount > 0 ? 'PASS' : 'FAIL' : 'INSUFFICIENT_EVIDENCE'
      : outputShape && outputShape !== 'NOT_VERIFIED' ? 'FAIL' : 'INSUFFICIENT_EVIDENCE'
    add('output-shape', '终态output结构预检', '区分协议字段类型与业务非空要求。', '读取已归档结构；对照src/real-agent/responses-stream.ts的Array.isArray与length谓词，不从delta重建。',
      'output为非空数组；此项不代表消息内容及业务结果已通过', `类型=${outputShape ?? 'NOT_VERIFIED'}；长度=${supervisor.outputCount ?? 'NOT_VERIFIED'}`,
      arrayStatus, ['supervisor-stream', 'supervisor-journal'], ['identity', 'terminal'])
    const observedReject = observations.find(item => item.component === 'SUPERVISOR' && item.code !== null)
    const refusal = available && observedReject !== undefined && (captured ? observedReject.code === supervisor.firstError : observedReject.code === 'RESPONSES_OUTPUT_INVALID' && supervisor.firstError === 'RESPONSES_OUTPUT_INVALID')
    if (identity && refusal) firstFailure = observedReject!.code!
    add('acceptance', 'Supervisor完整响应接受条件', '收到完成事件仍须通过冻结校验。', '对照首次错误观察与独立角色结果；不重新解释未保存的原响应。',
      '完整终态通过既有Model/Usage/output及内容检查', refusal ? `首个有据拒绝：${firstFailure}；未进入可信业务结果接受。` : captured && supervisor.status === 'RESPONSE_VALIDATED' ? 'Provider最终接受事件已记录；不代表Coding任务完成。' : '没有足够原始记录确定首次拒绝。',
      refusal ? 'FAIL' : captured && supervisor.status === 'RESPONSE_VALIDATED' ? 'PASS' : 'INSUFFICIENT_EVIDENCE', ['supervisor-stream', 'supervisor-journal'], ['identity'])
    const usage = [executor.inputTokens, executor.outputTokens, executor.totalTokens]
    const validUsage = usage.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      && executor.totalTokens === Number(executor.inputTokens) + Number(executor.outputTokens)
    const executorPass = executor.resultBound === true && (executor.status === 'PASS_STREAMING_COMPATIBILITY_ONLY' || captured && executor.status === 'RESPONSE_VALIDATED') && executor.completedCount === 1 && validUsage
      && executor.model === 'deepseek-v4-pro-0813'
    add('executor', 'Executor独立结果', 'Supervisor失败不能覆盖另一Provider的成功。', '复核独立角色结果、完成事件、冻结模型标签与Usage算术；不冒充重放原响应验证。',
      '角色归档PASS，完成事件及Usage一致', `结果=${executor.status ?? 'NOT_VERIFIED'}；Usage=${usage.map(value => value ?? 'NOT_VERIFIED').join('/')}`,
      captured && executor.roleStarted === false ? 'NOT_RUN' : captured && executor.status === 'FAILED' ? 'FAIL' : !executor.journalAvailable || !executor.status || executor.status === 'NOT_VERIFIED' || usage.some(value => value == null) || executor.model === 'NOT_VERIFIED'
        ? 'INSUFFICIENT_EVIDENCE' : executorPass ? 'PASS' : 'FAIL', ['executor-stream', 'executor-journal'], ['identity'])
    add('attribution', '根因证据充分性', '拒绝位置不是责任归属。', '确认是否保留原终态output类型、长度及上游/本地对照，不能仅靠事件时间排序。',
      '具有可定位差异的终态结构及上下游对照', arrayStatus === 'INSUFFICIENT_EVIDENCE' ? '原终态结构与Response ID未保存；不能区分缺失/null/非数组/空数组，也不能确认上游或Parser责任。' : '存在结构投影，但仍缺上下游对照；类型或业务拒绝本身不能证明责任方。',
      successful ? 'NOT_APPLICABLE' : 'INSUFFICIENT_EVIDENCE', ['supervisor-stream', 'supervisor-journal'], ['identity'])
    if (captured) {
      add('capture-integrity', '快照与运行收尾', '区分完整捕获与尚未收尾/异常退出/写入失败。', '核对原子快照与事件日志、绑定、丢弃计数及实际Node退出记录。',
        '安全事件及快照一致；进程退出状态单独记录', `完整性=${anchor.integrity}；运行=${anchor.captureOutcome}；Node exit=${anchor.nodeExitCode ?? 'NOT_VERIFIED'}`,
        anchor.integrity === 'COMPLETE' ? 'PASS' : 'INSUFFICIENT_EVIDENCE', ['stream-summary'], ['identity'])
      add('run-outcome', '运行级结果', 'Provider响应接受不等于规划/候选或完整任务通过。', '读取调用方生命周期收尾，不自动触发重新执行。', '本次受控操作正常收尾', String(anchor.captureOutcome),
        successful ? 'PASS' : anchor.captureOutcome === 'FAILED' ? 'FAIL' : 'INSUFFICIENT_EVIDENCE', ['stream-summary'], ['identity'])
      if (identity && firstFailure === 'NOT_VERIFIED' && typeof anchor.firstObservedFailure === 'string') firstFailure = anchor.firstObservedFailure
    }
    add('windows-precheck', 'Windows路径预检', '此任务仅验收Streaming，无Windows工具执行。', '按案例类型选择规则。', '适用Windows授权执行', 'NOT_APPLICABLE：未执行Windows任务。', 'NOT_APPLICABLE', [])
    if (arrayStatus === 'INSUFFICIENT_EVIDENCE') missing.push('Supervisor completed.response.output的存在性、类型；若为数组则需长度和允许公开的元素类型。')
    missing.push(captured ? '若需归责：同一响应在源端与本地解析后的独立安全结构对照。' : '原始Response ID及逐事件绑定；原Node数值退出回执。')
    if (!captured) missing.push('若需归责：同一响应在上游接收与本地解析后的安全结构对照。')
  } else {
    const execution = fields('execution'), analysis = fields('path-analysis')
    add('host', '已完成的文件修改与测试', '先确认用户已获得的工作，避免误报工具未执行。', '核对Host计数与绑定的TEST_COMMAND退出码。', '1次修改、1次执行，Node exit0',
      `修改=${execution.hostMutations ?? 'NOT_VERIFIED'}；执行=${execution.hostExecutions ?? 'NOT_VERIFIED'}`,
      execution.hostMutations === 1 && execution.hostExecutions === 1 && detail.evidence.some(item => item.id === 'node-test' && item.fields.exitCode === 0)
        ? 'PASS' : 'INSUFFICIENT_EVIDENCE', detail.evidence.filter(item => item.id === 'execution' || item.id === 'node-test').map(item => item.id), ['identity'])
    add('paths', '授权路径与Worker参数预检', '仅在已有绑定的授权路径和Worker路径时比较。', '比较历史签名程序路径与Worker进程路径，沿用src/multi-agent/coding-authorization-v2.ts的scopeSchema严格相等约束。',
      '授权program与Worker process.execPath相等', analysis.differentProgramPaths === true ? '归档快照中的两个程序路径不同。' : '可信路径输入不足。',
      analysis.differentProgramPaths === true ? 'FAIL' : 'INSUFFICIENT_EVIDENCE', ['path-analysis'], ['identity'])
    if (identity && analysis.firstDispatchError === 'WINDOWS_VALIDATOR_RESULT_REJECTED') firstFailure = 'WINDOWS_VALIDATOR_RESULT_REJECTED'
    add('dispatch', 'Validator结果拒绝边界', 'EOF和启动器异常可能是下游表现。', '读取同Task/Run/Request的RESULT DISPATCH_ERROR，不从EOF字符串归因。',
      '独立验证结果被Controller接受', firstFailure,
      firstFailure === 'WINDOWS_VALIDATOR_RESULT_REJECTED' ? 'FAIL' : 'INSUFFICIENT_EVIDENCE', ['path-analysis'], ['identity'])
    const archived = detail.findings.find(item => item.verificationStatus === 'DOCUMENTED_ANALYSIS' && item.evidenceReferences.includes('path-analysis'))
    verifiedRoot = identity && !!archived && evidence('path-analysis')?.level === 'ARCHIVED_REPORT' && firstFailure !== 'NOT_VERIFIED'
    if (verifiedRoot) rootCause = '历史源码复盘及离线复现已确认：Controller授权的Node路径与Worker进程路径不一致，违反原路径一致性约束；不是本轮自动发现的Worker原始reason。'
    add('historical-root', '历史复盘根因', '明确区分事后结论与故障当时已知事实。', '展示已归档源码分析/离线复现结论，不把报告文字当作实时检测。',
      '存在绑定的归档复盘和路径差异证据', verifiedRoot ? rootCause : '缺少绑定的历史复盘证据，无法确认根因。',
      verifiedRoot ? 'PASS' : 'INSUFFICIENT_EVIDENCE', ['path-analysis', 'repair-review'], ['identity'], 'ARCHIVED_REVIEW')
    add('later-acceptance', '修复后独立验收', '后续成功不改写原失败任务。', '展示后续独立任务验收报告及TEST_ONLY证明范围。', '后续PASS_WINDOWS_E2E且明确离线夹具边界',
      evidence('repair-acceptance') ? '后续独立Windows验收PASS，仅真实隔离加OFFLINE_TEST_ONLY夹具。' : '后续验收记录不可用。',
      evidence('repair-acceptance') ? 'PASS' : 'INSUFFICIENT_EVIDENCE', ['repair-acceptance'], ['identity'], 'ARCHIVED_REVIEW')
    add('sse-precheck', 'Responses终态预检', 'Windows离线夹具不调用模型。', '按案例类型选择规则。', '适用Responses请求', 'NOT_APPLICABLE：无模型SSE请求。', 'NOT_APPLICABLE', [])
    if (!verifiedRoot) missing.push('匹配当前Task/Run/Request的路径快照及已验证复盘。')
    missing.push('原Worker拒绝reason未留存；历史归因不等同于恢复该原字段。')
  }
  const sourceRefs = detail.evidence.map(item => item.id)
  const passed = (id: string) => checks.find(item => item.checkId === id)?.status === 'PASS'
  const result: DiagnosticCase = { caseId: `${detail.summary.id}-diagnostic-v1`, taskId, runId, kind,
    status: verifiedRoot ? 'PASS' : 'INSUFFICIENT_EVIDENCE', evidenceCutoff: 'HISTORICAL_REVIEW_NOT_BLIND_DIAGNOSIS',
    summary: { completed: !identity ? '证据身份缺失或不一致，无法对当前任务作完成判断。' : isSse ? '本次兼容性验收未整体通过；不属于Coding任务完成。' : evidence('repair-acceptance') ? '原故障任务未完成；修复后另一次独立任务已有受限验收。' : '原故障任务未完成；后续验收证据尚不足。',
      failedStage: isSse ? 'Supervisor完整响应验收' : '独立Validator结果验收',
      finishedWork: isSse ? [passed('transport') ? `Supervisor已连接并收到${fields('supervisor-stream').deltaCount}次有效增量；不代表最终验收通过。` : 'Supervisor连接与增量尚缺充分证据。',
        passed('executor') ? `Executor独立Streaming兼容性已通过；Usage ${fields('executor-stream').inputTokens}/${fields('executor-stream').outputTokens}/${fields('executor-stream').totalTokens}。` : 'Executor独立结果需查看下方证据检查。']
        : [passed('host') ? 'Trusted Host已完成文件修改，真实Node测试exitCode=0。' : '文件修改与Node测试详情尚需补证。', '完成状态与后续验收分别展示，不改写原任务。'],
      nextAction: isSse ? '当前证据只能定位拒绝位置；不要重试。未来另行授权时由已有遥测记录最小终态结构。' : verifiedRoot ? '历史路径修复及后续受限验收已完成；无需重复运行此案例。' : '先补齐绑定的路径与复盘证据，不重新执行。',
      noRepeat: ['不重跑第五次LIVE或Windows E2E。', '不复用历史授权、不自动修复或调用模型。'] }, observedEvents: observations,
    checks, finding: { symptom: isSse ? '终端显示增量后，外层LIVE_FAILED。' : '客户端EOF，启动器E2E_CHILD_FAILED。', firstObservedFailure: firstFailure,
      rootCause, rootCauseStatus: verifiedRoot ? 'VERIFIED' : 'NOT_VERIFIED', attributionSource: verifiedRoot ? 'ARCHIVED_REVIEW' : 'NOT_VERIFIED', evidenceReferences: sourceRefs,
      hypotheses: isSse ? [{ description: '上游或中转终态结构与本地严格接受条件不一致。', status: 'HYPOTHESIS', supportingEvidence: firstFailure !== 'NOT_VERIFIED' ? ['supervisor-journal'] : [], opposingEvidence: [] },
        { description: '本地解析或提取过程存在差异；当前没有字段丢失证据。', status: 'HYPOTHESIS', supportingEvidence: [], opposingEvidence: [] }] : [],
      missingEvidence: missing, secondaryEffects: isSse ? ['RESPONSES_FINAL_REJECTED / LIVE_FAILED为后续包装。'] : ['EOF / E2E_CHILD_FAILED为后续现象；Worker原始reason未知。'],
      propagation: isSse ? '依据同请求日志的明确错误码与归档汇总；时间顺序本身不构成因果证明。' : '传播解释来自事后调用链复盘；不从EOF单独推断根因。' },
    history: [ { phase: 'FIRST_SNAPSHOT', status: identity ? 'PASS' : 'INSUFFICIENT_EVIDENCE', description: '故障时机器记录；与后续分析标签分离。', evidenceReferences: sourceRefs.filter(id => evidence(id)?.level === 'RAW_RECORD') },
      { phase: 'LATER_DIAGNOSIS', status: verifiedRoot ? 'PASS' : 'INSUFFICIENT_EVIDENCE', description: verifiedRoot ? '事后源码复盘；已验证根因。' : '事后调查仍缺少原始终态结构，不升级为已验证。', evidenceReferences: sourceRefs.filter(id => evidence(id)?.level === 'ARCHIVED_REPORT') },
      { phase: 'REPAIR_REGRESSION', status: fields('repair-review').regression === 'ARCHIVED_53_OF_53_PASS' ? 'PASS' : evidence('repair-review') ? 'INSUFFICIENT_EVIDENCE' : 'NOT_RUN', description: evidence('repair-review') ? '归档修复及离线回归；仅明确记录的回归通过才显示PASS，非本轮重跑。' : '无可展示的业务修复回归；遥测补丁不等于根因修复。', evidenceReferences: evidence('repair-review') ? ['repair-review'] : [] },
      { phase: 'FINAL_ACCEPTANCE', status: evidence('repair-acceptance') ? 'PASS' : 'NOT_RUN', description: evidence('repair-acceptance') ? '后续独立任务的限定验收；不是原任务变成成功。' : '未进行新的真实验收。', evidenceReferences: evidence('repair-acceptance') ? ['repair-acceptance'] : [] } ],
    aiDiagnosis: 'NOT_IMPLEMENTED', displayOnly: true }
  if (captured) {
    result.evidenceCutoff = 'CAPTURED_RUN_SNAPSHOT'
    result.status = successful && identity ? 'PASS' : 'INSUFFICIENT_EVIDENCE'
    result.summary.completed = successful && identity ? '本次受控操作正常收尾；不代表Coding任务完成。' : anchor.captureOutcome === 'FAILED' ? '本次受控运行失败，未签发可信完成结果。' : '运行未收尾或证据不完整；无法确认最终结果。'
    result.summary.failedStage = successful ? '未观察到故障' : `Responses / ${anchor.firstFailurePhase ?? 'NOT_VERIFIED'}`
    result.summary.nextAction = successful ? '无需重复执行；正常结果与Coding审批仍有独立边界。' : '先查看本次检查与安全快照；不要自动重试或归责第三方。缺失证据需独立补充。'
    result.finding.symptom = successful ? '没有观察到运行失败。' : '本次运行的Provider或调用方报告失败/未完整收尾。'
    result.finding.firstObservedFailure = successful ? 'NOT_APPLICABLE' : firstFailure
    result.finding.rootCause = successful ? '未观察到故障，不生成根因结论。' : firstFailure === 'NOT_VERIFIED' ? '缺少首次错误证据；不能确认失败边界或根因。' : '已记录本次失败边界；现有证据不足以确认责任方或深层根因。'
    result.finding.hypotheses = []
    result.finding.secondaryEffects = observations.some(event => event.code === 'RESPONSES_FINAL_REJECTED') ? ['同一Request后的RESPONSES_FINAL_REJECTED是包装事件；保留此前首发码。'] : []
    result.finding.missingEvidence = successful ? [] : missing
    result.finding.propagation = '首个已观察错误与同Request包装码分别保留；日志顺序不单独证明跨组件因果。'
    result.capture = { integrity: anchor.integrity === 'COMPLETE' ? 'COMPLETE' : 'PARTIAL', physicalRequests: Number(anchor.physicalRequests),
      ...(anchor.entryVersion === 3 ? { entryVersion: 3 as const } : {}),
      billing: String(anchor.billing), toolsExecuted: typeof anchor.toolsExecuted === 'number' ? anchor.toolsExecuted : null,
      fileMutations: typeof anchor.fileMutations === 'number' ? anchor.fileMutations : null, processExitCode: typeof anchor.nodeExitCode === 'number' ? anchor.nodeExitCode : null, observationStatus: 'OBSERVED' }
    result.precheckCandidate = { applicableKind: kind === 'CODING_TRIAL' ? 'CODING_TRIAL' : 'RESPONSES_SSE', triggerCheckIds: checks.filter(item => item.status === 'FAIL').map(item => item.checkId), rootCauseVerified: false, automaticPromotion: 'FORBIDDEN', repairStatus: 'NOT_RUN' }
    if (kind === 'CODING_TRIAL') {
      result.summary.failedStage = successful ? '未观察到故障' : `Coding Trial / ${anchor.firstFailurePhase ?? 'NOT_VERIFIED'}`
      result.summary.finishedWork = [passed('plan') ? '已观察到规划接受；不代表工具授权。' : '规划尚未通过或证据不足，参见逐项检查。',
        passed('candidate') ? '候选进入人工审阅；不代表人工批准或Checkpoint接受。' : '候选未通过或未执行，不触发自动修复。']
    }
    result.history = result.history.filter(item => item.phase === 'FIRST_SNAPSHOT' || item.phase === 'REPAIR_REGRESSION' || item.phase === 'FINAL_ACCEPTANCE')
    result.history[0].description = '本次运行自动捕获的事实快照；不包含未来修复答案或Codex结论。'
  }
  return result
}
