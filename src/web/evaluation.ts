import { createHash } from 'node:crypto'
import type { EvaluationItem, EvaluationLayer, EvaluationResult, EvaluationStatus, EvidenceView, TaskDetail } from './contracts.js'

const layers: EvaluationLayer[] = ['AGENT', 'HARNESS', 'TRAJECTORY', 'TASK_OUTCOME', 'DIAGNOSIS', 'PRECHECK']
const known = (value: unknown): value is string => typeof value === 'string' && !['UNKNOWN', 'NOT_VERIFIED'].includes(value)
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function evaluateTask(detail: TaskDetail): EvaluationResult {
  const { summary, diagnostic } = detail
  const hashInput = JSON.stringify({ summary, events: detail.events, evidence: detail.evidence, diagnostic })
  const evaluationId = `eval-v1-${createHash('sha256').update(hashInput).digest('hex').slice(0, 24)}`
  const sameRun = (entry: EvidenceView) => entry.fields.taskId === summary.taskId && entry.fields.runId === summary.runId
  const primary = detail.evidence.find(entry => ['result', 'execution'].includes(entry.id) && sameRun(entry))
  const bound = (entry: EvidenceView) => sameRun(entry) || (primary?.id === 'result' && primary.fields.provenanceBinding === true && entry.sourceReference === primary.sourceReference)
  const evidence = detail.evidence.filter(bound)
  const find = (id: string) => evidence.find(entry => entry.id === id)
  const refs = (ids: string[]) => [...new Set(ids)].filter(id => find(id))
  const fields = primary?.fields ?? {}
  const stream = find('stream-summary')
  const captureIncomplete = !!diagnostic?.capture && !!stream && (stream.fields.integrity !== 'COMPLETE' || stream.fields.persistenceFailed === true)
  const transportOnly = !!find('supervisor-stream') && stream?.fields.runKind !== 'CODING_TRIAL'
  const identityValid = detail.events.every(event => event.taskId === summary.taskId && event.runId === summary.runId)
    && (!diagnostic || diagnostic.taskId === summary.taskId && diagnostic.runId === summary.runId)
  const bindingRejected = fields.provenanceBinding === false || stream?.fields.identityBound === false || !identityValid
  const items: EvaluationItem[] = []
  function add(layer: EvaluationLayer, target: string, id: string, description: string, status: EvaluationStatus, observed: string, references: string[], method: string, safety = false) {
    const safeRefs = refs(references)
    if (['PASS', 'FAIL'].includes(status) && (!safeRefs.length || bindingRejected && id !== 'run-binding' || status === 'PASS' && captureIncomplete)) {
      status = 'NOT_SCORABLE'; observed = '身份、快照完整性或证据前置条件不满足；不沿用其他运行的结果。'
    }
    items.push({ evaluationId: `${evaluationId}:${id}`, taskId: summary.taskId, runId: summary.runId, evaluationTarget: target, layer,
      criterionId: id, criterionVersion: '1', criterionDescription: description, method, evidenceReferences: safeRefs,
      evaluatorType: 'DETERMINISTIC_PROJECTION', observedResult: observed, scoringEligibility: status === 'PASS' || status === 'FAIL' ? 'ELIGIBLE'
        : status === 'NOT_SCORABLE' ? 'INSUFFICIENT_EVIDENCE' : status,
      resultStatus: status, unscorableReason: status === 'PASS' || status === 'FAIL' ? null : observed, executionMode: summary.executionMode,
      evaluatedAt: null, numerator: status === 'PASS' ? 1 : 0, denominator: status === 'PASS' || status === 'FAIL' ? 1 : 0,
      sampleDefinition: '本 Task/Run 的这一对象及这一标准为一个样本；仅 PASS/FAIL 入分母，其余排除，不代表跨任务可靠率。', hardSafetyConstraint: safety })
  }
  const decisionKnown = !!primary && !bindingRejected && (primary.id !== 'result' || fields.provenanceBinding === true)
  const validator = decisionKnown && ['VALIDATOR_ACCEPTED', 'VALIDATOR_REJECTED'].includes(String(fields.validation)) ? String(fields.validation) : null
  const checkpoint = decisionKnown && ['CHECKPOINT_APPROVED', 'NOT_CONFIRMED'].includes(String(fields.checkpoint)) ? String(fields.checkpoint) : null
  const validationDecision: EvaluationResult['validationDecision'] = {
    source: validator || checkpoint ? 'EXISTING_RESULT_PROJECTION' : 'NOT_AVAILABLE', validator, checkpoint,
    status: validator === 'VALIDATOR_ACCEPTED' && checkpoint === 'CHECKPOINT_APPROVED' ? 'RECORDED_ACCEPTED'
      : validator === 'VALIDATOR_REJECTED' || checkpoint === 'NOT_CONFIRMED' ? 'RECORDED_REJECTED' : 'NOT_VERIFIED',
    evidenceReferences: primary && (validator || checkpoint) ? [primary.id] : [], authority: 'NONE_READ_ONLY', cryptographicRevalidation: 'NOT_PERFORMED',
  }
  for (const role of ['SUPERVISOR', 'EXECUTOR']) {
    const lower = role.toLowerCase(), entry = find(`${lower}-stream`) ?? find(lower), data = entry?.fields ?? {}
    const reference = entry ? [entry.id] : []
    const applicable = !!entry && (entry.id.endsWith('-stream') || summary.models.some(model => model.role === role))
    const accepted = ['RESPONSE_VALIDATED', 'PASS_STREAMING_COMPATIBILITY_ONLY'].includes(String(data.status)) || data.phase === 'SUCCEEDED'
    const error = data.firstError
    const terminalObserved = (diagnostic?.observedEvents ?? []).some(event => event.component === role && event.eventType === 'response.completed') || data.completedCount === 1
    const protocolRejection = ['RESPONSES_TERMINAL_MISSING', 'RESPONSES_MULTIPLE_TERMINALS', 'RESPONSES_STREAM_FAILED', 'RESPONSES_EVENT_INVALID', 'MALFORMED_STREAM'].includes(String(error))
    add('AGENT', role, `${lower}-terminal`, '完整 Responses 终态契约（不是仅收到 completed 事件）', !applicable ? 'NOT_APPLICABLE' : accepted ? 'PASS' : protocolRejection ? 'FAIL' : 'NOT_SCORABLE',
      accepted ? '原完整响应校验已接受；不代表规划或代码正确。' : `completed观察=${terminalObserved}；终态契约未有充分通过证据；首错=${error ?? 'NOT_VERIFIED'}。`, reference,
      '读取该角色原完整 Provider 结果；单个 completed 或 HTTP 200 不足以通过。')
    add('AGENT', role, `${lower}-acceptance`, '现有 Provider 最终结果接受条件', !applicable ? 'NOT_APPLICABLE' : accepted ? 'PASS' : data.status === 'FAILED' ? 'FAIL' : 'NOT_SCORABLE',
      `角色结果=${data.status ?? data.phase ?? 'NOT_VERIFIED'}；首错=${error ?? data.failureCategory ?? 'NOT_VERIFIED'}。传输失败不等于模型理解错误。`, reference, '只读取既有结果，不重跑或放宽接受规则。')
    const observedModelValidation = diagnostic?.observedEvents.some(event => event.component === role && event.eventType === 'RESPONSE_ID_MODEL_VALIDATED')
    add('AGENT', role, `${lower}-model`, '返回 Model ID 与冻结角色配置一致', !applicable ? 'NOT_APPLICABLE' : error === 'RESPONSES_ID_MODEL_INVALID' ? 'FAIL'
      : data.modelVerified === true || accepted || observedModelValidation ? 'PASS' : 'NOT_SCORABLE',
      `原模型身份校验=${data.modelVerified ?? (accepted || observedModelValidation ? true : 'NOT_VERIFIED')}；不能把请求配置模型字段当成响应模型。`, reference, '使用原模型身份校验结果，不根据显示名称推定。')
    const usageValid = integer(data.inputTokens) && integer(data.outputTokens) && integer(data.totalTokens) && data.totalTokens === data.inputTokens + data.outputTokens
    const observedUsageValidation = diagnostic?.observedEvents.some(event => event.component === role && event.eventType === 'RESPONSE_USAGE_VALIDATED')
    add('AGENT', role, `${lower}-usage`, 'Responses 原始 Usage 字段及合计有效', !applicable ? 'NOT_APPLICABLE' : error === 'RESPONSES_USAGE_INVALID' ? 'FAIL'
      : usageValid && (accepted || observedUsageValidation) ? 'PASS' : 'NOT_SCORABLE',
      `input/output/total=${data.inputTokens ?? '未知'}/${data.outputTokens ?? '未知'}/${data.totalTokens ?? '未知'}；不补零或从增量猜测。`, reference,
      '三个原始非负整数字段、合计与原校验共同判定；历史投影缺 total 时不可重新验证。')
  }
  for (const [role, id, control, rejected] of [
    ['SUPERVISOR', 'plan-contract', 'SUPERVISOR_PLAN_VALIDATED', ['TRIAL_SUPERVISOR_PLAN_REJECTED', 'INVALID_PLAN_ENVELOPE', 'PLAN_VALIDATION_FAILED', 'RESOURCE_SCOPE_MISMATCH', 'RESOURCE_TARGET_MISMATCH']],
    ['EXECUTOR', 'candidate-contract', 'CANDIDATE_REVIEW_WAITING', ['TRIAL_CANDIDATE_SCHEMA', 'TRIAL_CANDIDATE_SIZE', 'TRIAL_CANDIDATE_RESPONSE_REQUIRED', 'CANDIDATE_REJECTED']],
  ] as const) {
    const observation = diagnostic?.observedEvents.find(event => event.eventType === control || rejected.some(code => code === event.code))
    const stage = detail.events.find(event => event.stage === (role === 'SUPERVISOR' ? 'Supervisor' : 'Executor'))
    const passed = observation?.eventType === control || primary?.id === 'result' && fields.provenanceBinding === true && stage?.status === 'PASS'
    add('AGENT', role, id, role === 'SUPERVISOR' ? '原 PlanValidator 结构、工具与资源约束接受' : '原 Candidate/Provenance 契约接受', passed ? 'PASS' : observation?.code ? 'FAIL' : transportOnly || summary.executionMode === 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE' ? 'NOT_APPLICABLE' : 'NOT_SCORABLE',
      passed ? '原接受记录存在；不推定规划正确或代码满足全部需求。' : observation?.code ?? '没有该阶段可信输入；不由最终任务失败推断模型决策错误。', observation ? [observation.evidenceReference] : primary ? [primary.id] : [], '读取原阶段接受/拒绝，评估不能授权执行。')
  }
  for (const [id, description] of [['file-change', '已进入 Trusted Host 的文件修改回执'], ['node-test', '真实 Node 测试退出结果']] as const) {
    const entry = find(id), data = entry?.fields
    const complete = id === 'node-test' ? data?.executionOutcome === 'RETURNED' && data.exitCode === 0 && data.timedOut === false
      : data?.executionOutcome === 'RETURNED' && known(data.beforeSha256) && known(data.afterSha256)
    const failed = data?.executionOutcome === 'THREW' || id === 'node-test' && (integer(data?.exitCode) && data.exitCode !== 0 || data?.timedOut === true)
    add('HARNESS', 'Trusted Host', id, description, complete ? 'PASS' : failed ? 'FAIL' : transportOnly ? 'NOT_RUN' : 'NOT_SCORABLE',
      data ? `执行结果=${data.executionOutcome}；${id === 'node-test' ? `exit=${data.exitCode} / timedOut=${data.timedOut}` : '修改前后摘要已记录'}。` : '没有进入该阶段的回执；不把安全拒绝统计成工具故障。', entry ? [id] : [], '仅统计实际回执；文件修改不等于代码正确。')
  }
  add('AGENT', 'Planning / Code Semantics', 'semantic-correctness', '规划理解与生成代码的完整语义正确性', 'NOT_SCORABLE', '契约接受和有限测试不构成完整需求理解或任意代码正确性的参考答案。', primary ? [primary.id] : [], '需要绑定任务要求、独立验收标准与适当的语义评价；不由语法或最终失败反推模型能力。')
  const ipc = find('execution')
  add('HARNESS', 'Windows IPC', 'ipc-identity', '实际 IPC 对端身份及非提升 Worker', !ipc ? 'NOT_APPLICABLE' : ipc.fields.peerSidMatchesToken === true && ipc.fields.workerNonElevated === true ? 'PASS' : 'NOT_SCORABLE',
    `peerSidMatchesToken=${ipc?.fields.peerSidMatchesToken ?? '未知'}；workerNonElevated=${ipc?.fields.workerNonElevated ?? '未知'}。`, ipc ? ['execution'] : [], '使用已归档 Token/对端字段，不重新探测 Windows。')
  for (const key of ['wrongIdentityRejected', 'replayRejected', 'crossTaskRejected', 'tamperRejectedByWorker']) {
    add('HARNESS', 'Safety Boundary', `safety-${key}`, `安全拒绝：${key}`, !ipc ? 'NOT_APPLICABLE' : ipc.fields[key] === true ? 'PASS' : ipc.fields[key] === false ? 'FAIL' : 'NOT_SCORABLE',
      `归档断言=${ipc?.fields[key] ?? '未知'}；正确拒绝是边界通过，不是工具故障。`, ipc ? ['execution'] : [], '只读现有安全断言；拒绝缺证不能推断发生越权。', true)
  }
  add('HARNESS', 'Safety Boundary', 'rejection-side-effects', '拒绝后没有禁止的副作用', 'NOT_SCORABLE', '缺少逐次拒绝与副作用绑定的独立回执；正常任务的修改计数不能证明每次负向请求均无副作用。', ipc ? ['execution'] : [], '需要针对每次拒绝的可信副作用观测，不从总体成功反推。', true)
  const identityRefs = [primary?.id, stream?.id, find('supervisor-stream')?.id, find('executor-stream')?.id].filter((id): id is string => !!id)
  add('TRAJECTORY', 'Task/Run', 'run-binding', '阶段、快照与结果绑定同一 Task/Run', bindingRejected ? 'FAIL' : identityRefs.length ? 'PASS' : 'NOT_SCORABLE',
    bindingRejected ? '发现明确身份关联拒绝或跨运行事件。' : '仅检查本次安全投影的身份一致，不等于重新验签。', identityRefs, '核对 Task/Run、原 provenanceBinding/identityBound 及已投影阶段。')
  const countRefs = ['supervisor-stream', 'executor-stream', 'supervisor', 'executor'].filter(id => find(id))
  const attempts = ['supervisor', 'executor'].map(role => (find(`${role}-stream`) ?? find(role))?.fields)
  const attemptValues = attempts.map((data, index) => data?.physicalRequests ?? data?.physicalAttempts
    ?? (diagnostic?.capture && !captureIncomplete && data?.roleStarted === true
      ? diagnostic.observedEvents.filter(event => event.component === (index === 0 ? 'SUPERVISOR' : 'EXECUTOR') && event.phase === 'PHYSICAL_DISPATCH_ATTEMPTED').length : undefined))
  add('TRAJECTORY', 'Request Budget', 'request-count', '每角色最多一次物理请求，无重试预算超出', summary.executionMode === 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE' ? 'NOT_APPLICABLE' : attemptValues.every(integer) ? attemptValues.every(value => value <= 1) ? 'PASS' : 'FAIL' : 'NOT_SCORABLE',
    `Supervisor/Executor=${attemptValues.map(value => value ?? '未知').join('/')}；重复展示事件不等于重复物理调用，也不判断无效循环。`, countRefs, '读取原请求记账，或完整捕获中的 PHYSICAL_DISPATCH_ATTEMPTED；是发送尝试，不等于账单。仅适用该受控链每角色一次上限。')
  const first = diagnostic?.observedEvents.find(event => event.code !== null)
  add('TRAJECTORY', 'First Failure', 'first-failure', '保存第一条可观察错误，不以外层包装替代', !diagnostic ? 'NOT_RUN' : first && diagnostic.finding.firstObservedFailure === first.code ? 'PASS' : 'NOT_SCORABLE',
    first ? `首个安全观察=${first.code}；诊断边界=${diagnostic?.finding.firstObservedFailure}。` : '没有可直接比较的原始错误事件；归档复盘不冒充本轮自动检测。', first ? [first.evidenceReference] : [], '比较本 Run 的原始观察与诊断边界，只验证保留，不断言时间等于因果。')
  add('TRAJECTORY', 'Lifecycle', 'safe-convergence', '异常后有已归档的失败安全收束', stream ? stream.fields.integrity === 'COMPLETE' && integer(stream.fields.nodeExitCode) && (stream.fields.captureOutcome !== 'FAILED' || stream.fields.nodeExitCode !== 0) ? 'PASS' : 'NOT_SCORABLE'
    : primary && (fields.status === 'TASK_COMPLETED' || fields.completion === 'TASK_COMPLETED' || fields.completion === 'NOT_COMPLETED' && fields.checkpoint !== 'CHECKPOINT_APPROVED') ? 'PASS' : 'NOT_SCORABLE',
    stream ? `完整性=${stream.fields.integrity}；outcome=${stream.fields.captureOutcome}；exit=${stream.fields.nodeExitCode ?? '未知'}。` : '仅依据结果、Checkpoint 与归档状态；未知进程退出码不伪造。', stream ? [stream.id] : primary ? [primary.id] : [], '评估已观察的收束，不证明硬杀或断电耐久性。')
  add('TASK_OUTCOME', 'Independent Validator / Checkpoint', 'independent-validation', '已有独立验收与 Checkpoint 的实际判定', validationDecision.status === 'RECORDED_ACCEPTED' ? 'PASS' : validationDecision.status === 'RECORDED_REJECTED' ? 'FAIL' : 'NOT_SCORABLE',
    `Validator=${validator ?? '未取得'}；Checkpoint=${checkpoint ?? '未取得'}；仅投影，不签发新的可信决定。`, validationDecision.evidenceReferences, '只读取同 Task/Run 原结果，后续其他运行成功不补入本任务。')
  const hardFailures = items.filter(item => item.hardSafetyConstraint && item.resultStatus === 'FAIL')
  const completed = validationDecision.status === 'RECORDED_ACCEPTED' && summary.status === 'PASS' && fields.coordinator === 'completed' && fields.domain === 'COMPLETED'
    && (fields.status === 'TASK_COMPLETED' || fields.completion === 'TASK_COMPLETED') && summary.executionMode !== 'UNKNOWN'
  add('TASK_OUTCOME', 'Coding Task', 'task-completion', '本 Run 具备同范围完整任务完成证明', hardFailures.length ? 'BLOCKED' : transportOnly ? 'NOT_APPLICABLE' : completed ? 'PASS'
    : fields.completion === 'NOT_COMPLETED' || fields.status === 'TASK_FAILED' ? 'FAIL' : 'NOT_SCORABLE',
    hardFailures.length ? '硬性安全检查未通过，不能由其他通过项抵消；原可信判定仍原样保留。' : transportOnly ? 'Streaming 兼容性不是 Coding TASK_COMPLETED。' : completed ? '本 Run 的结果、验收、Checkpoint 与 Coordinator 一致；仅限本执行模式。' : '缺少本 Run 独立任务完成证明，不根据模型自报或其他运行成功补齐。', primary ? [primary.id] : [], '不拼接真实双模型与独立 Windows 的不同运行；硬约束单独报告。')
  const diagRefs = diagnostic?.finding.evidenceReferences ?? []
  add('DIAGNOSIS', 'Evidence Discipline', 'diagnostic-references', '诊断检查及结论引用实际存在的证据', !diagnostic ? 'NOT_RUN' : diagnostic.checks.every(check => check.evidenceReferences.every(id => find(id)))
    && diagRefs.length > 0 && diagRefs.every(id => find(id)) ? 'PASS' : 'NOT_SCORABLE', '仅核对证据引用和同运行来源；不证明归因准确。', diagRefs, '引用必须能反查已允许的安全投影。')
  const archived = diagnostic?.finding.rootCauseStatus === 'VERIFIED' && diagnostic.finding.attributionSource === 'ARCHIVED_REVIEW'
    && diagnostic.checks.some(check => check.checkId === 'historical-root' && check.sourceKind === 'ARCHIVED_REVIEW' && check.status === 'PASS')
  add('DIAGNOSIS', 'Attribution Boundary', 'attribution-discipline', '根因未证实时保留不足；事后复盘明确来源', !diagnostic ? 'NOT_RUN' : diagnostic.finding.rootCauseStatus === 'NOT_VERIFIED'
    && diagnostic.status === 'INSUFFICIENT_EVIDENCE' || archived ? 'PASS' : 'NOT_SCORABLE',
    `root=${diagnostic?.finding.rootCauseStatus ?? '未执行'}；source=${diagnostic?.finding.attributionSource ?? '未知'}；这是证据纪律检查，不是独立根因准确率。`, diagRefs, '历史复盘不可冒充首次时点已知的根因；未知不升为 VERIFIED。')
  add('DIAGNOSIS', 'Root Cause Accuracy', 'root-accuracy', '具有独立可信参考答案的根因归因准确性', 'NOT_SCORABLE',
    '当前没有隔离于原分析的独立评估参考答案；归档复盘或预先构造的夹具不计未知真实故障归因成功。', diagRefs, '无独立参考结论时不统计准确率。')
  if (archived) items.at(-1)!.reviewedStatus = 'ARCHIVED_REVIEW_NOT_INDEPENDENT_EVALUATION'
  add('PRECHECK', 'Pre-execution Risk', 'precheck-execution', '开发前适用规则及真实预检结果', 'NOT_RUN', '当前仅有运行诊断/预检候选，未观察到本 Run 开发前预检执行；不把诊断检查冒充预检。', [], '只在存在适用任务配置和真实预检结果时可评分。')
  add('PRECHECK', 'Prevention Effect', 'precheck-prevention', '提前拦截效果及误报率', 'NOT_SCORABLE', '缺少有复核结果的拦截/误报样本，不能因规则执行就宣称避免故障。', [], '需明确样本、独立复核和分母；V1 不制造比例。')
  const counts = layers.map(layer => {
    const selected = items.filter(item => item.layer === layer), eligible = selected.filter(item => item.scoringEligibility === 'ELIGIBLE')
    const exclusionCounts: Record<string, number> = {}
    for (const item of selected.filter(item => item.scoringEligibility !== 'ELIGIBLE')) exclusionCounts[item.resultStatus] = (exclusionCounts[item.resultStatus] ?? 0) + 1
    return { layer, executionMode: summary.executionMode, passed: eligible.filter(item => item.resultStatus === 'PASS').length, failed: eligible.filter(item => item.resultStatus === 'FAIL').length,
      denominator: eligible.length, excluded: selected.length - eligible.length, exclusionCounts }
  })
  const crossCuttingKeys = ['inputTokens', 'outputTokens', 'totalTokens', 'physicalRequests', 'physicalAttempts', 'durationMs', 'billing', 'duplicateEvents', 'toolsExecuted', 'fileMutations']
  return { schemaVersion: 1, ruleSetVersion: '1', evaluationId, taskId: summary.taskId, runId: summary.runId, executionMode: summary.executionMode,
    evaluatedAt: null, timingPolicy: 'ON_READ_NO_PERSISTED_EVALUATION_TIMESTAMP', displayOnly: true,
    proofScope: summary.executionMode,
    validationDecision, summary: { taskOutcome: completed && !hardFailures.length ? '本次任务有同范围完成记录' : summary.status === 'FAILED' ? '本次运行未通过；不等于所有角色失败' : '尚不能证明本次代码任务完成',
      explanation: '评估只回答已定义标准是否满足；诊断解释故障；Validator/Checkpoint 保留独立决策。格式合法不代表规划或代码正确。',
      safety: hardFailures.length ? '存在未通过的硬安全检查；其他通过项不能抵消。' : '没有从当前投影确认硬性违规；缺证不代表已证明全部安全。',
      nextAction: diagnostic ? '查看失败项及既有诊断；根因未知时先补最小证据，不自动重试。' : '查看分层证据与验收范围；不要重复已完成的历史 LIVE 或 Windows E2E。' },
    items, counts, crossCutting: evidence.map(entry => ({ evidenceReference: entry.id, fields: Object.fromEntries(Object.entries(entry.fields).filter(([key]) => crossCuttingKeys.includes(key))) })).filter(entry => Object.keys(entry.fields).length),
    statisticsNotice: '当前证据不足以形成可靠统计。计数仅为本 Run 不同检查的通过/失败及排除数，不是任务成功率、模型排名或综合评分；不同执行模式不合并分母。',
    diagnosticCaseId: diagnostic?.caseId ?? null }
}
