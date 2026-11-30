import type { EvaluationLayer, EvaluationResult, EvidenceView } from '../../src/web/contracts'
import './evaluation.css'

const names: Record<EvaluationLayer, string> = { AGENT: '模型与规划', HARNESS: '工具与 Harness', TRAJECTORY: '执行轨迹', TASK_OUTCOME: '最终任务', DIAGNOSIS: '故障诊断', PRECHECK: '开发前预检' }
export function EvaluationPanel({ value, evidence, onDiagnosis }: { value: EvaluationResult; evidence: EvidenceView[]; onDiagnosis: () => void }) {
  return <section className="evaluation" aria-label="分层 Agent 评估">
    <header className="evaluation-intro"><span className="eyebrow">EVALUATION V1 / EVIDENCE, NOT A SCORE</span><h3>{value.summary.taskOutcome}</h3><p>{value.summary.explanation}</p>
      <p className="evaluation-scope"><b>证明范围</b> <code>{value.proofScope}</code><br />PASS_LIVE 仅指真实模型范围；PASS_WINDOWS_E2E 为独立 Windows + 离线 TEST_ONLY；PASS_OFFLINE 不等于真实第三方验收。不同运行不拼成生产 E2E。</p>
      <p>{value.summary.safety}</p><p>{value.summary.nextAction}</p>
    </header>
    <aside className="evaluation-authority" aria-label="独立可信判定"><h3>可信验收 ≠ 评估 ≠ 诊断</h3><dl><div><dt>原 Validator</dt><dd>{value.validationDecision.validator ?? 'NOT_VERIFIED'}</dd></div><div><dt>原 Checkpoint</dt><dd>{value.validationDecision.checkpoint ?? 'NOT_VERIFIED'}</dd></div><div><dt>只读记录状态</dt><dd>{value.validationDecision.status}</dd></div></dl>
      <p>读取已有结果投影，本页不重新验签、不签发授权、不批准任务。来源：{value.validationDecision.evidenceReferences.join(' / ') || '尚未取得独立任务验收'}。</p></aside>
    <p className="evaluation-notice">{value.statisticsNotice}</p>
    <section className="evaluation-safety" aria-label="硬性安全约束"><h3>硬性安全边界 / 不可被其他结果抵消</h3>{value.items.filter(item => item.hardSafetyConstraint).map(item => <p key={item.criterionId}><span className={`evaluation-status ${item.resultStatus}`}>{item.resultStatus}</span> {item.criterionDescription}</p>)}</section>
    {value.counts.map(count => <section key={count.layer} className="evaluation-layer" aria-label={names[count.layer]}>
      <header><h3>{names[count.layer]}</h3><p>通过 {count.passed} · 失败 {count.failed} · 可评分检查分母 {count.denominator} · 排除 {count.excluded}</p></header>
      <p className="muted">排除分类：{Object.entries(count.exclusionCounts).map(([key, number]) => `${key} ${number}`).join(' / ') || '无'}。仅本运行、同层检查计数，不是样本成功率。</p>
      {value.items.filter(item => item.layer === count.layer).map(item => <details className="evaluation-item" data-criterion-id={item.criterionId} key={item.criterionId}>
        <summary><span className={`evaluation-status ${item.resultStatus}`}>{item.resultStatus}</span><strong>{item.criterionDescription}</strong><small>{item.evaluationTarget}</small></summary>
        <dl>{[['标准 / 版本', `${item.criterionId} / ${item.criterionVersion}`], ['判定方法', item.method], ['实际观察', item.observedResult], ['评分资格', item.scoringEligibility], ['不能评分的原因', item.unscorableReason ?? '可评分'], ['分子 / 分母', `${item.numerator} / ${item.denominator}`], ['样本定义与排除规则', item.sampleDefinition], ['运行模式', item.executionMode], ['独立复核状态', item.reviewedStatus ?? '没有独立评估复核'], ['评估时间', '按读取时派生；没有持久化评估时间，不伪造历史执行时间']].map(([key, text]) => <div key={key}><dt>{key}</dt><dd>{text}</dd></div>)}</dl>
        {item.evidenceReferences.map(id => {
          const entry = evidence.find(candidate => candidate.id === id)
          return entry && <details className="evaluation-evidence" key={id}><summary>证据 {id} · {entry.level}</summary><p className="reference">{entry.sourceReference}</p><dl>{Object.entries(entry.fields).map(([key, field]) => <div key={key}><dt>{key}</dt><dd>{field === null ? 'NOT_VERIFIED' : String(field)}</dd></div>)}</dl></details>
        })}
        {!item.evidenceReferences.length && <p className="muted">没有适用的安全证据引用，不补造证据。</p>}
        {item.resultStatus === 'FAIL' && value.diagnosticCaseId && <button className="text-button" onClick={onDiagnosis}>查看已有故障诊断 →</button>}
      </details>)}
    </section>)}
    <details className="evaluation-dimensions"><summary>横向维度 · Token / 请求 / 延迟 / 副作用（不合成评分）</summary>{value.crossCutting.map(entry => <div key={entry.evidenceReference}><h4>{entry.evidenceReference}</h4><dl>{Object.entries(entry.fields).map(([key, field]) => <div key={key}><dt>{key}</dt><dd>{field === null ? 'NOT_VERIFIED' : String(field)}</dd></div>)}</dl></div>)}<p>未知字段不补零。发送尝试不是账单；重复事件不证明重复请求；没有定价证据时不推算费用。</p></details>
    <footer className="muted"><code>{value.evaluationId}</code><p>确定性只读派生 / ruleset {value.ruleSetVersion} · AI Judge 未实施 · Shadow Diagnosis 未执行。</p></footer>
  </section>
}
