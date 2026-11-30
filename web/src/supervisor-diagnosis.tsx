import type { SupervisorDiagnosisView } from '../../src/web/contracts'

export function SupervisorDiagnosisPanel({ values = [] }: { values?: SupervisorDiagnosisView[] }) {
  return <section className="diagnostic-panel supervisor-diagnosis" aria-label="Supervisor AI 候选诊断">
    <header><h3>Supervisor AI 候选诊断 · 只读</h3></header>
    <p>程序检查与 AI 假设分开展示。引用存在不等于支持因果结论；AI 不拥有可信验收权。</p>
    {!values.length && <div className="empty panel"><h4>未执行 Supervisor 诊断</h4><p>没有可展示的已保存结果。页面不会请求模型、执行工具或自动重新运行任务。</p></div>}
    {values.map(value => <article className="panel finding" key={value.caseId} data-ai-case={value.caseId}>
      <span className="eyebrow">{value.source} / {value.targetRole} / {value.status}</span>
      {value.shadow && <aside aria-label="Shadow 独立诊断状态"><h4>Shadow Diagnosis · {value.shadow.status}</h4><p>原任务状态保持不变；此结果不拥有执行或验收权。</p><p>Shadow Run：{value.shadow.runId} · {value.shadow.policy}</p><p>Codex 初始诊断：{value.shadow.codexBaseline}；双方对照：{value.shadow.comparison}；根因准确性：{value.shadow.rootAccuracy}</p><p>参考加载：{value.shadow.reference}。诊断先封存，再读取事后参考；不是未知故障盲测。</p></aside>}
      <h4>{value.targetRole === 'EXECUTOR' ? 'Executor 独立成功分支' : `待验证分析 · ${value.caseId}`}</h4>
      <p>{value.source === 'OFFLINE_SIMULATED_PROVIDER' ? '这是模拟 Provider 的离线契约结果，不是真实 GPT 诊断，不是未知故障盲测。' : value.source === 'LIVE_MODEL_DIAGNOSIS'
        ? 'LIVE_MODEL_DIAGNOSIS · 真实模型功能验收，已知历史案例，非未知故障盲测；根因仍未经独立验证。' : '本条记录未通过完整校验，实际诊断来源和有效性尚未确认。'}</p>
      {value.status === 'NOT_APPLICABLE' ? <p>无需诊断 · NOT_APPLICABLE。Executor Streaming 的独立成功保持不变，不等于完整 Coding E2E 通过。</p>
        : value.status === 'INVALID' ? <p role="status">诊断输出无效 · 安全校验拒绝。候选内容不予展示。</p>
          : value.status === 'INSUFFICIENT_EVIDENCE' ? <p role="status">INSUFFICIENT_EVIDENCE · 绑定材料不足，无法验证已保存结果，不展示候选。</p>
            : <><p><b>T0 程序定位的首次边界：</b>{value.firstFailure}</p>
              <p className="root-status HYPOTHESIS">AI 原因尚未确认 · NOT_VERIFIED / {value.conclusion?.status}</p>
              <p>{value.conclusion?.explanation}</p>
              {value.conflict && <p role="status">AI 与程序边界存在冲突，需进一步核查；不覆盖确定性诊断。</p>}
              {value.candidates.length === 0 && <p>Supervisor 保留证据不足，未提出候选根因。</p>}
              {value.candidates.map(candidate => <details className="diagnostic-evidence" key={candidate.id} data-ai-candidate={candidate.id}>
                <summary>HYPOTHESIS · 待验证候选：{candidate.description}</summary>
                <p>状态：HYPOTHESIS；尚无独立因果验证。</p>
                <h5>支持证据（模型引用，非因果证明）</h5><References ids={candidate.supportingEvidence} value={value} />
                <h5>反对证据（模型引用）</h5><References ids={candidate.opposingEvidence} value={value} />
                <h5>缺失证据</h5><ul>{candidate.missingEvidence.map(text => <li key={text}>{text}</li>)}</ul>
                <h5>建议如何验证（未执行）</h5><p>{candidate.verification}</p>
                <details><summary>相关 T0 确定性检查 · v1</summary>{value.checks.map(check => <p key={check.checkId}>{check.status} · {check.name}：{check.actual}</p>)}</details>
              </details>)}
              <h5>为什么尚不能确认 / 下一步所需证据</h5><ul>{value.conclusion?.missingEvidence.map(text => <li key={text}>{text}</li>)}</ul>
              {value.suggestions.map((suggestion, index) => <details key={index}><summary>最小验证建议（未执行）</summary><p>{suggestion.description}</p><References ids={suggestion.evidenceReferences} value={value} /></details>)}
              {value.repairDirections.map(direction => <details key={direction.hypothesisId}><summary>可能的修复方向 · NOT_RUN</summary><p>依赖假设：{direction.hypothesisId}</p><p>前提：{direction.prerequisite}</p><p>{direction.suggestion}</p></details>)}
            </>}
      <p>没有执行修复，没有自动重试。是否重跑应由获得授权的操作者在补齐证据后决定；无需为查看此结果再次执行任务。</p>
      <details className="diagnostic-observations"><summary>AI 诊断专业证据与证明范围</summary>
        <dl>{Object.entries({ Case: value.caseId, Task: value.taskId, Run: value.runId, Request: value.requestIds?.join(' / ') ?? 'NOT_VERIFIED',
          diagnosisId: value.diagnosisId ?? 'NOT_VERIFIED', T0_projection_SHA256: value.inputDigest ?? 'NOT_VERIFIED', ruleVersion: 'Supervisor Diagnosis V1', modelRole: 'SUPERVISOR',
          responseValidation: value.responseValidation, resultCode: value.code, proofScope: value.proofScope,
          diagnosisTask: value.executionIdentity?.taskId ?? 'NOT_VERIFIED', diagnosisRun: value.executionIdentity?.runId ?? 'NOT_VERIFIED',
          diagnosisRequest: value.executionIdentity?.requestId ?? 'NOT_VERIFIED', billing: value.executionIdentity?.billing ?? 'NOT_VERIFIED',
          rootAccuracy: 'NOT_SCORABLE · 独立参考分母 0', repairStatus: value.repairStatus, authority: value.authority }).map(([key, text]) => <div key={key}><dt>{key}</dt><dd>{text}</dd></div>)}</dl>
        <p>重验 Schema、身份、T0 摘要和引用；响应接受状态来自对应运行的安全归档记录，刷新不会调用模型；不是签名真实性验证。历史参考复核、Evaluation、Validator 和 Checkpoint 保持独立。</p>
        {value.sourceDigests?.map((source, index) => <details key={index}><summary>T0 证据来源摘要 · {source.evidenceIds.join(' / ')}</summary><p className="reference">SHA256: {source.sha256}</p></details>)}
      </details>
    </article>)}
  </section>
}

function References({ ids, value }: { ids: string[]; value: SupervisorDiagnosisView }) {
  return <>{ids.length === 0 && <p>未提供；不代表不存在反证。</p>}{ids.map(id => {
    const evidence = value.evidence.find(entry => entry.id === id)
    return evidence && <details className="diagnostic-evidence" key={id}><summary>T0 安全证据 · {id}</summary>
      <dl>{Object.entries(evidence.fields).map(([field, text]) => <div key={field}><dt>{field}</dt><dd>{text === null ? 'NOT_VERIFIED' : String(text)}</dd></div>)}</dl>
    </details>
  })}</>
}
