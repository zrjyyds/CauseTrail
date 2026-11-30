import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { EvidenceView, TaskDetail, TaskList, ViewStatus } from '../../src/web/contracts'
import './style.css'
import { LiveOutput } from './live-progress'
import { DiagnosticOverview, DiagnosticPanel } from './diagnostics'
import { EvaluationPanel } from './evaluation'
import { SupervisorDiagnosisPanel } from './supervisor-diagnosis'
import { Workbench } from './workbench'
import type { WorkbenchRunView } from '../../src/web/workbench-contract'

const labels: Record<ViewStatus, string> = { PASS: 'PASS', FAILED: 'FAILED', BLOCKED: 'BLOCKED', NOT_VERIFIED: 'NOT VERIFIED', NOT_APPLICABLE: 'N/A' }
function Badge({ status }: { status: ViewStatus }) { return <span className={`badge ${status}`}>{labels[status]}</span> }
const date = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : 'UNKNOWN · 未记录时间'
async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, credentials: 'same-origin' })
  if (!response.ok) throw new Error(`HTTP ${response.status} · 只读视图不可用`)
  return response.json() as Promise<T>
}
function Evidence({ value }: { value: EvidenceView }) {
  return <section className="evidence-card" id={`evidence-${value.id}`}><header><h3>{value.label}</h3><span className="eyebrow">{value.level}</span></header>
    <p className="reference">{value.sourceReference}</p><dl>{Object.entries(value.fields).map(([key, entry]) => <div key={key}><dt>{key}</dt><dd>{entry === null ? 'UNKNOWN' : String(entry)}</dd></div>)}</dl></section>
}
function App() {
  const token = /^#workbench=([a-f0-9]{64})$/.exec(location.hash)?.[1]
  const [list, setList] = useState<TaskList | null>(null)
  const [selected, setSelected] = useState(token ? '' : location.hash.slice(1))
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [inspector, setInspector] = useState(false)
  const [newSession, setNewSession] = useState(0)
  const [workspaceHint, setWorkspaceHint] = useState('')
  const [activeDraft, setActiveDraft] = useState<WorkbenchRunView | null>(null)
  const [drafts, setDrafts] = useState<WorkbenchRunView[]>([])
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [error, setError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('ALL')
  const [tab, setTab] = useState('chain')
  const [revision, setRevision] = useState(0)
  const [updated, setUpdated] = useState<string | null>(null)
  useEffect(() => {
    if (token) document.title = 'CauseTrail · Coding Workbench'
  }, [token])
  useEffect(() => {
    const controller = new AbortController()
    const refresh = () => { void get<TaskList>('/api/tasks', controller.signal).then(value => {
      setList(value); setError(''); setUpdated(new Date().toISOString())
      if (!token) setSelected(current => current || value.tasks[0]?.id || '')
    }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)) }) }
    refresh()
    const timer = setInterval(refresh, 10000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [revision, token])
  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    setDetail(null); setDetailError('')
    void get<TaskDetail>(`/api/tasks/${encodeURIComponent(selected)}`, controller.signal).then(setDetail).catch(reason => {
      if (!controller.signal.aborted) setDetailError(String(reason))
    })
    return () => controller.abort()
  }, [selected, revision])
  const choose = (id: string) => { setSelected(id); if (!token) location.hash = id; setTab('chain'); setInspector(true) }
  const tasks = list?.tasks.filter(task => (filter === 'ALL' || task.status === filter)
    && `${task.taskName} ${task.taskId} ${task.runId} ${task.executionMode}`.toLowerCase().includes(query.toLowerCase())) ?? []
  const workspaces = [...new Set(drafts.map(item => item.run.workspace))]
  const openSession = (workspace?: string) => {
    if (workspace !== undefined) setWorkspaceHint(workspace)
    setActiveDraft(null); setSettingsOpen(false); setInspector(false); setNewSession(value => value + 1)
  }
  return <div className={token ? 'console desktop-console' : 'console'}><aside className="sidebar">
    {token ? <><div className="brand">Cause<span>Trail</span></div>
      <button className="primary new-session" onClick={() => openSession()}>＋ 新会话</button>
    </> : <><a className="brand" href="/">mini<span>code</span><b>Evidence console / 01</b></a>
      <div className="local"><i />LOCAL · READ ONLY</div></>}
    <h2>运行档案 <small>{list?.tasks.length ?? '—'}</small></h2>
    <label className="search"><span>筛选 Task / Run</span><input aria-label="搜索任务" placeholder="名称、Task ID 或 Run ID" value={query} onChange={event => setQuery(event.target.value)} /></label>
    <label className="search"><span>状态</span><select aria-label="筛选状态" value={filter} onChange={event => setFilter(event.target.value)}><option value="ALL">全部状态</option>{Object.keys(labels).filter(value => value !== 'NOT_APPLICABLE').map(value => <option key={value}>{value}</option>)}</select></label>
    <nav aria-label="历史任务">{token && workspaces.length > 0 && <><h2>工作区</h2>{workspaces.map(workspace =>
      <button className="workspace-entry" key={workspace} title={workspace} onClick={() => openSession(workspace)}>{workspace.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace}</button>)}</>}
      {token && drafts.length > 0 && <><h2>本地 Coding 会话</h2>{drafts.map(draft =>
      <button key={draft.run.runId} className={`task ${activeDraft?.run.runId === draft.run.runId ? 'active' : ''}`}
        onClick={() => { setActiveDraft(draft); setSettingsOpen(false) }}><span className="draft-label">待授权</span>
        <strong>{draft.run.objective.slice(0, 86)}</strong><small>{draft.run.workspace}</small></button>)}</>}
      {tasks.map(task => <button key={task.id} className={`task ${selected === task.id ? 'active' : ''}`} onClick={() => choose(task.id)}>
      <div><Badge status={task.status} /><span className="mode">{task.executionMode === 'FORMAL_LIVE_RECORDED' ? 'LIVE · RECORDED' : task.executionMode === 'LIVE_TEST_ONLY' ? 'LIVE · TEST_ONLY' : task.executionMode === 'OFFLINE_SSE_FIXTURE' ? 'SSE · OFFLINE' : task.executionMode === 'UNKNOWN' ? 'MODE UNKNOWN' : 'WINDOWS · OFFLINE'}</span></div>
      <strong>{task.taskName}</strong><code>{task.runId}</code><small>{date(task.startedAt)}</small>
    </button>)}{list && tasks.length === 0 && <p className="empty">没有匹配记录。未找到或不安全的文件不会自动补齐。</p>}</nav>
    {token ? <button className="settings-entry" onClick={() => setSettingsOpen(value => !value)} aria-expanded={settingsOpen}>⚙ 设置</button>
      : <footer>证据只读，不是授权入口。<br />模型调用 / 审批 / 恢复均未开放。</footer>}</aside>
    <main className={token && inspector ? 'with-inspector' : undefined}>
      <header className="topbar"><span>{token ? 'CODING WORKBENCH' : 'MINICODE / EVIDENCE-DRIVEN AI CODING HARNESS'}</span>
        <div className="topbar-actions">{token && <button className="refresh" onClick={() => setInspector(value => !value)} aria-expanded={inspector}>运行检查</button>}
          <button className="refresh" onClick={() => setRevision(value => value + 1)}>刷新证据 ↻</button></div></header>
      {error && <p role="alert" className="error">{error}</p>}{detailError && <p role="alert" className="error">{detailError}</p>}
      {token ? <Workbench token={token} settingsOpen={settingsOpen} openSettings={() => setSettingsOpen(true)} closeSettings={() => setSettingsOpen(false)}
        activeDraft={activeDraft} setActiveDraft={setActiveDraft} updateDrafts={setDrafts} newSession={newSession} workspaceHint={workspaceHint} />
        : <section className="intro"><div className="eyebrow">TRUST THE EVIDENCE, NOT THE CLAIM.</div><h1>执行有迹可循。<br /><span>结论有据可查。</span></h1><p>真实历史任务 → 可信执行链 → 故障证据。<br />{list?.streaming === 'READ_ONLY_SSE' ? '历史快照每 10 秒刷新；活跃运行通过只读 SSE 展示增量。' : '历史快照每 10 秒刷新；当前服务未连接活跃模型流。'}</p></section>}
      {(!token || inspector) && <section className={token ? 'workbench-inspector' : undefined} aria-label="执行与证据">
      {list?.notices.length ? <details className="notices"><summary>部分历史记录未纳入（{list.notices.length} 类）</summary>{list.notices.map(notice => <p key={notice}>{notice}</p>)}</details> : null}
      {!detail && !detailError && <p className="empty">{selected ? '正在读取安全证据视图…' : '等待本地历史记录。'}</p>}
      {detail && <><section className="task-heading"><div><div className="eyebrow">SELECTED RUN / {detail.summary.evidenceStatus}</div><h2>{detail.summary.taskName}</h2></div><Badge status={detail.summary.status} /></section>
        <div className="identity"><p><b>TASK</b><code>{detail.summary.taskId}</code></p><p><b>RUN</b><code>{detail.summary.runId}</code></p><p><b>MODE</b><code>{detail.summary.executionMode}</code></p><p><b>TIME</b><code>{date(detail.summary.startedAt)} → {date(detail.summary.endedAt)}</code></p></div>
        <div className="boundary">{detail.summary.executionMode === 'FORMAL_LIVE_RECORDED' ? '正式 LIVE 报告的只读投影。Token、时间及审批统计不构成 PASS_LIVE；外部正式验收仍为 NOT_VERIFIED。' : detail.summary.executionMode === 'LIVE_TEST_ONLY' ? '真实模型 + 受控 TEST_ONLY。此任务不等于已联合验证 Windows 独立 Validator。' : detail.summary.executionMode === 'OFFLINE_SSE_FIXTURE' ? '本地 HTTP/SSE 离线夹具。只验证流式接线和 Plan/Candidate，不执行工具，不是 Windows 隔离或任务完成验收。' : detail.summary.executionMode === 'UNKNOWN' ? 'NOT_VERIFIED：没有足够字段证明运行模式，不推定真实模型或独立 Windows 隔离。' : '真实 Windows 隔离 + 离线固定夹具。不包含真实模型调用。'} 展示归档字段，不重新签发可信 receipt。</div>
        {detail.diagnostic && <DiagnosticOverview value={detail.diagnostic} />}
        {detail.summary.models.length > 0 && <div className="models">{detail.summary.models.map(model => <span key={model.role}>{model.role} <b>{model.model}</b> / {model.provider}</span>)}</div>}
        <div className="tabs" role="tablist" aria-label="任务视图">{[['chain', '执行链'], ['evaluation', '分层评估'], ['diagnostics', `故障诊断 · ${detail.diagnostic?.checks.length ?? detail.findings.length}`], ['evidence', `证据摘要 · ${detail.evidence.length}`]].map(([key, label]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'selected' : ''} onClick={() => setTab(key)}>{label}</button>)}</div>
        {tab === 'evaluation' && detail.evaluation && <EvaluationPanel value={detail.evaluation} evidence={detail.evidence} onDiagnosis={() => setTab('diagnostics')} />}
        {tab === 'diagnostics' && detail.diagnostic && <DiagnosticPanel value={detail.diagnostic} evidence={detail.evidence} />}
        {tab === 'diagnostics' && <SupervisorDiagnosisPanel values={detail.supervisorDiagnoses} />}
        {tab === 'chain' && <section className="chain" aria-label="执行链">{detail.events.map((event, index) => <article key={event.eventId} className={`stage ${event.status}`}><div className="stage-number">0{index + 1}</div><div><h3>{event.stage}</h3><p>{event.status === 'NOT_APPLICABLE' ? '此夹具无该模型阶段，不伪造执行记录。' : event.evidenceLevel === 'NOT_VERIFIED' ? '现有投影未取得足够证据。' : '归档执行记录；不是浏览器重新执行。'}</p><small>{date(event.timestamp)} / {event.evidenceLevel}</small>{event.failureCode && <code className="failure-code">{event.failureCode}</code>}<button className="text-button" onClick={() => { setTab('evidence') }}>查看来源摘要 ↗</button></div><Badge status={event.status} /></article>)}<p className="muted">节点按架构排列，不代表时间顺序或已证明的因果关系；无来源的 parentEventId 保持空值。</p></section>}
        {tab === 'diagnostics' && !detail.diagnostic && <section>{detail.findings.length === 0 ? <div className="empty panel"><h3>未记录可展示的故障结论</h3><p>这不代表已证明不存在问题。不从 PASS 状态推导所有能力均已验收。</p></div> : detail.findings.map((finding, index) => <article className="finding panel" key={index}><span className="eyebrow">{finding.verificationStatus} / CONFIDENCE {finding.rootCauseConfidence}</span><h3>{finding.symptom}</h3><dl>{[['第一条有据错误', finding.firstObservedFailure], ['根因与证明边界', finding.rootCause], ['受影响组件', finding.affectedComponent], ['既有修复 / 建议', finding.suggestedAction], ['修复后独立验收', finding.repairedOutcome]].map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl><p className="reference">证据 ID：{finding.evidenceReferences.join(' / ')}</p><button className="text-button" onClick={() => setTab('evidence')}>查看关联证据 ↗</button></article>)}</section>}
        {tab === 'evidence' && <section className="evidence">{detail.evidence.map(value => <Evidence key={value.id} value={value} />)}<p className="muted">只展示字段白名单；不提供原始 Payload、签名材料、源文件、磁盘浏览或任意路径下载。</p></section>}
        {detail.liveProgress && <LiveOutput key={detail.summary.id} id={detail.summary.id} taskId={detail.summary.taskId} runId={detail.summary.runId} />}
      </>}
      <footer className="main-footer"><span>READ-ONLY VIEW ≠ TRUSTED AUTHORIZATION</span><span>列表读取：{updated ? new Date(updated).toLocaleTimeString('zh-CN') : '—'}</span></footer></section>}
    </main></div>
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)
