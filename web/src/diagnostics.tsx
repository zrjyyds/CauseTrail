import type { DiagnosticCase, DiagnosticStatus, EvidenceView } from '../../src/web/contracts'
import './diagnostics.css'

const labels: Record<DiagnosticStatus, string> = { PASS: 'PASS · 有据通过', FAIL: 'FAIL · 条件拒绝', NOT_RUN: 'NOT_RUN · 未执行', NOT_APPLICABLE: 'NOT_APPLICABLE · 不适用', INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE · 证据不足' }
const rootLabel = { VERIFIED: '已验证根因 · 历史复盘', HYPOTHESIS: '候选原因 · 未验证', NOT_VERIFIED: '根因尚未确认 · NOT_VERIFIED' }

export function DiagnosticOverview({ value }: { value: DiagnosticCase }) {
  return <section className="diagnostic-overview" aria-label="故障摘要"><span className="eyebrow">CAUSETRAIL / DIAGNOSTIC {value.capture ? `V${value.capture.entryVersion ?? 2}` : 'V1'} / READ ONLY</span>
    <h3>{value.summary.completed}</h3><p><b>出了什么问题：</b>{value.summary.failedStage} · {value.finding.firstObservedFailure}</p>
    <p className={`root-status ${value.finding.rootCauseStatus}`}>{rootLabel[value.finding.rootCauseStatus]}</p>
    <p>{value.finding.rootCause}</p><p><b>下一步：</b>{value.summary.nextAction}</p>
    {value.capture && <><p>{value.capture.billing === 'NO_REAL_MODEL_OFFLINE' ? '这是本地离线故障注入，没有调用真实模型，也没有产生模型费用。' : '发送尝试不等于计费确认；已发出的请求可能产生费用，不会自动重试。'}</p><dl aria-label="运行捕获与副作用"><div><dt>证据状态</dt><dd>{value.capture.observationStatus} / {value.capture.integrity}</dd></div>
      <div><dt>物理发送尝试 / 计费</dt><dd>{value.capture.physicalRequests}（已记录） / {value.capture.billing}</dd></div>
      <div><dt>工具执行 / 文件修改</dt><dd>{value.capture.toolsExecuted ?? 'NOT_VERIFIED'} / {value.capture.fileMutations ?? 'NOT_VERIFIED'}</dd></div>
      <div><dt>进程退出码</dt><dd>{value.capture.processExitCode ?? 'NOT_VERIFIED'}</dd></div></dl></>}
    <details><summary>已完成的工作与不需重复的操作</summary><ul>{[...value.summary.finishedWork, ...value.summary.noRepeat].map(text => <li key={text}>{text}</li>)}</ul></details>
  </section>
}

export function DiagnosticPanel({ value, evidence }: { value: DiagnosticCase; evidence: EvidenceView[] }) {
  const references = (ids: string[]) => ids.map(id => {
    const entry = evidence.find(item => item.id === id)
    return entry && <details className="diagnostic-evidence" key={id}><summary>证据 {id} · {entry.level}</summary>
      <p className="reference">{entry.sourceReference}</p><dl>{Object.entries(entry.fields).map(([key, field]) => <div key={key}><dt>{key}</dt><dd>{field === null ? 'NOT_VERIFIED' : String(field)}</dd></div>)}</dl></details>
  })
  return <section className="diagnostic-panel" aria-label="分层诊断流程">
    <header><h3>逐项诊断 / 可复核的检查</h3><span className={`check-status ${value.status}`}>{labels[value.status]}</span></header>
    <p className="muted">检查结果不等于任务状态。{value.capture ? '以下检查从本次运行安全快照自动派生；原始观察与诊断结论分别保存。' : '以下为当前程序对历史证据的只读检查；事后复盘单独标注，不是当时系统已知的结论。'}</p>
    <ol className="diagnostic-checks">{value.checks.map(check => <li key={check.checkId}><details data-check-id={check.checkId}>
      <summary><span className={`check-status ${check.status}`}>{labels[check.status]}</span><strong>{check.name}</strong><small>{check.sourceKind === 'ARCHIVED_REVIEW' ? '事后归档复盘' : '确定性规则'} / v{check.ruleVersion}</small></summary>
      <dl>{[['为什么检查', check.reason], ['检查方法', check.method], ['前置条件', check.prerequisiteCheckIds.join(' → ') || '无'], ['预期', check.expected], ['实际', check.actual], ['继续或停止', check.next]].map(([key, text]) => <div key={key}><dt>{key}</dt><dd>{text}</dd></div>)}</dl>
      {references(check.evidenceReferences)}{check.evidenceReferences.length === 0 && <p className="muted">无适用证据；没有触发执行。</p>}
    </details></li>)}</ol>
    <article className="panel finding"><h3>现象、拒绝边界与根因</h3><dl>
      <div><dt>直接现象</dt><dd>{value.finding.symptom}</dd></div><div><dt>首次有据失败</dt><dd>{value.finding.firstObservedFailure}</dd></div>
      <div><dt>根因状态</dt><dd>{rootLabel[value.finding.rootCauseStatus]} / {value.finding.attributionSource}</dd></div>
      <div><dt>归因结论</dt><dd>{value.finding.rootCause}</dd></div><div><dt>传播边界</dt><dd>{value.finding.propagation}</dd></div>
    </dl><h4>仍缺少的证据</h4><ul>{value.finding.missingEvidence.map(text => <li key={text}>{text}</li>)}</ul>
      {value.finding.hypotheses.map(item => <details key={item.description}><summary>HYPOTHESIS · {item.description}</summary><p>未验证；没有置信百分比。支持：{item.supportingEvidence.join(', ') || '未记录'}；反对：{item.opposingEvidence.join(', ') || '未记录'}。</p></details>)}
    </article>
    <section className="diagnostic-history"><h3>证据时间边界 / 不是盲测结果</h3>{value.history.map(item => <details key={item.phase}><summary><b>{item.phase}</b> <span className={`check-status ${item.status}`}>{labels[item.status]}</span></summary><p>{item.description}</p>{references(item.evidenceReferences)}</details>)}
      <p className="muted">本区仅展示确定性检查与历史复盘；Supervisor 候选见下方独立区。未执行 Shadow Diagnosis；未来盲测只能使用对应时点的首次快照，不能输入后续结论。</p>
      {value.precheckCandidate && <p className="muted">预检候选：{value.precheckCandidate.applicableKind} / 触发检查 {value.precheckCandidate.triggerCheckIds.join(', ') || '无'}；根因未验证，禁止自动升级全局规则。修复：NOT_RUN。</p>}</section>
    <details className="diagnostic-observations"><summary>专业视图 · {value.observedEvents.length} 项允许公开的原始事件投影</summary>
      {value.observedEvents.filter(event => event.causeEventId).map(event => <p className="reference" key={event.eventId}>显式传播关联：{event.causeEventId} → {event.eventId}（{event.stage ?? 'MODEL'} / {event.code}）；不是仅按时间排序归因。</p>)}
      <p><code>{value.caseId}</code><br /><code>{value.taskId} / {value.runId}</code></p>
      <div className="diagnostic-event-scroll"><table><thead><tr><th>来源行</th><th>组件 / 请求</th><th>阶段 / 事件 / 错误</th><th>时间</th></tr></thead><tbody>{value.observedEvents.map(event => <tr key={event.eventId}><td>{event.evidenceReference}:{event.ordinal}</td><td>{event.component}<br />{event.requestId ?? 'NOT_VERIFIED'}</td><td>{event.phase}<br />{event.eventType}<br />{event.code}</td><td>{event.timestamp ?? 'NOT_VERIFIED'}</td></tr>)}</tbody></table></div>
      {value.observedEvents.length === 0 && <p>未投影原始事件；请查看绑定的执行摘要与事后证据，不能据此伪造事件。</p>}
    </details>
  </section>
}
