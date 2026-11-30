import { useEffect, useRef, useState, type FormEvent } from 'react'
import { workbenchRoles, type RoleSelection, type WorkbenchProvider, type WorkbenchRole, type WorkbenchRunView, type WorkbenchCheck,
  type WorkbenchSettingsView, type WorkbenchBackgroundView, type WorkbenchEvidenceView, type WorkbenchExperimentProgress,
  type ExtendedExperimentResults, type WorkbenchRunProgress } from '../../src/web/workbench-contract'
import './workbench.css'

const title = { SUPERVISOR: 'Supervisor', EXECUTOR: 'Executor' } as const
const protocolName = { 'openai-responses': 'OpenAI Responses', 'openai-compatible': 'Chat Completions' } as const
const newProvider = (): WorkbenchProvider => ({ id: '', name: '', baseUrl: '', protocol: 'openai-responses',
  enabled: true, models: [], chatOutputLimit: 'max_completion_tokens' })
const roleDefaults: RoleSelection = { providerId: '', model: '', temperature: null, maxInputTokens: 24576,
  maxOutputTokens: 4096, maxTotalTokens: 28672 }
const failure: Record<string, string> = {
  WORKBENCH_SETTINGS_CHANGED: '设置已由另一窗口修改。请重新打开工作台后再试。',
  WORKBENCH_HTTPS_BASE_URL_REQUIRED: '请填写有效的 HTTPS API Base URL。',
  WORKBENCH_ROLE_INVALID: '请核对模型选择、推理参数和角色预算。',
  WORKBENCH_CREDENTIAL_IN_SETTINGS: 'API Key 只能填写在凭据字段。',
  WORKBENCH_ABSOLUTE_WORKSPACE_REQUIRED: '请输入工作区的绝对路径。',
  WORKBENCH_WORKSPACE_UNAVAILABLE: '工作区目录不可用。',
  WORKBENCH_ROLE_UNAVAILABLE: '请在设置中为两个角色选择已启用的 Provider 和模型。',
  WORKBENCH_RUN_BUDGET_TOO_SMALL: 'Run 总预算必须覆盖两个角色的输入与输出预留。',
  WORKBENCH_CATALOG_CREDENTIAL_REQUIRED: '获取模型列表需要已启用的 Provider 和已保存的 API Key。',
  WORKBENCH_CATALOG_UNAVAILABLE: 'Provider 模型目录不可用。可以手动添加模型 ID。',
  WORKBENCH_CREDENTIAL_STORE_UNAVAILABLE: '当前 Windows 用户的凭据存储不可用。',
  WORKBENCH_BACKGROUND_SCOPE_REJECTED: '这个任务超出本次批准范围。请先取得对应授权。',
  WORKBENCH_BACKGROUND_AUTHORIZATION_REQUIRED: '本次授权缺失、失效或不可再用。',
  WORKBENCH_RUN_IN_PROGRESS: '请先完成当前任务的审批或运行。',
  WORKBENCH_PROJECT_FILE_REJECTED: '工作区文件不可读取或超出允许范围。',
  WORKBENCH_PROJECT_ENTRY_REJECTED: '项目入口必须在文件清单中。',
}
const backgroundStatus = { READY: '可运行', AUTHORIZATION_REQUIRED: '待授权', RUNNING: '正在运行',
  PASS: '独立验收通过', BLOCKED: '已停止', NOT_VERIFIED: '结果未验证' } as const

async function request<T>(token: string, route: string, payload?: unknown): Promise<T> {
  const response = await fetch('/api/workbench/' + route, { method: payload === undefined ? 'GET' : 'POST',
    headers: { 'x-causetrail-workbench': token, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) })
  if (!response.ok) {
    const { error } = await response.json() as { error: string }
    throw new Error(failure[error] ?? error)
  }
  return response.json() as Promise<T>
}

export function Workbench({ token, settingsOpen, closeSettings, openSettings, activeDraft, setActiveDraft, updateDrafts, newSession, workspaceHint }:
  { token: string; settingsOpen: boolean; closeSettings: () => void; openSettings: () => void; activeDraft: WorkbenchRunView | null;
    setActiveDraft: (value: WorkbenchRunView) => void; updateDrafts: (value: WorkbenchRunView[]) => void; newSession: number; workspaceHint: string }) {
  const [settings, setSettings] = useState<WorkbenchSettingsView | null>(null)
  const [section, setSection] = useState<'providers' | 'agents'>('providers')
  const [provider, setProvider] = useState<WorkbenchProvider>(newProvider)
  const [modelText, setModelText] = useState('')
  const [providerKey, setProviderKey] = useState<string | null>(null)
  const [workspace, setWorkspace] = useState('')
  const [objective, setObjective] = useState('')
  const [budget, setBudget] = useState(57344)
  const [roles, setRoles] = useState<WorkbenchSettingsView['roles']>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [checked, setChecked] = useState<{ id: string; value: WorkbenchCheck } | null>(null)
  const [background, setBackground] = useState<WorkbenchBackgroundView | null>(null)
  const [ordinary, setOrdinary] = useState(false)
  const [evidence, setEvidence] = useState<WorkbenchEvidenceView | null>(null)
  const [runProgress, setRunProgress] = useState<WorkbenchRunProgress | null>(null)
  const apiKey = useRef<HTMLInputElement>(null)
  useEffect(() => {
    let current = true
    void request<WorkbenchSettingsView>(token, 'settings').then(value => {
      if (current) { setSettings(value); setRoles(value.roles) }
    }).catch(reason => { if (current) setError(String(reason.message)) })
    void request<WorkbenchRunView[]>(token, 'drafts').then(value => { if (current) updateDrafts(value) })
      .catch(reason => { if (current) setError(String(reason.message)) })
    void request<{ ordinaryTasks: boolean }>(token, 'capabilities').then(value => { if (current) setOrdinary(value.ordinaryTasks) }).catch(() => {})
    return () => { current = false }
  }, [token, updateDrafts])
  useEffect(() => { setObjective(''); setMessage(''); setError(''); if (workspaceHint) setWorkspace(workspaceHint) }, [newSession, workspaceHint])
  useEffect(() => {
    let current = true, timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      try {
        const value = await request<WorkbenchBackgroundView | null>(token, 'background')
        if (!current) return
        setBackground(value)
        if (value?.status === 'RUNNING') {
          const progress = await request<WorkbenchRunProgress | null>(token, 'run-progress').catch(() => null)
          if (current) setRunProgress(progress)
        } else setRunProgress(null)
        if (!current) return
        timer = setTimeout(refresh, value ? 1500 : 3000)
      } catch { if (current) setError('无法读取后台执行状态') }
    }
    void refresh()
    return () => { current = false; clearTimeout(timer) }
  }, [token])
  useEffect(() => {
    let current = true
    void request<WorkbenchEvidenceView>(token, 'evidence').then(value => { if (current) setEvidence(value) }).catch(() => {})
    return () => { current = false }
  }, [token, background?.runId, background?.status])

  const act = async (body: () => Promise<void>) => {
    setError(''); setMessage(''); setBusy(true)
    try { await body() } catch (reason) { setError(reason instanceof Error ? reason.message : '操作未完成') }
    finally { setBusy(false) }
  }
  const selectProvider = (value: WorkbenchProvider | null) => {
    setProviderKey(value?.id ?? null)
    setProvider(value ?? newProvider())
    setModelText(value?.models.join('\n') ?? '')
    if (apiKey.current) apiKey.current.value = ''
  }
  const saveProvider = (event: FormEvent) => {
    event.preventDefault()
    if (!settings) return
    const models = [...new Set(modelText.split(/\s+/).filter(Boolean))]
    const value = { ...provider, models }
    const key = apiKey.current?.value ?? ''
    if (apiKey.current) apiKey.current.value = ''
    void act(async () => {
      const providers = [...settings.providers.filter(item => item.id !== providerKey), value]
      const selections = Object.fromEntries(workbenchRoles.flatMap(role => {
        const selected = settings.roles[role]
        if (!selected || (selected.providerId === value.id && !models.includes(selected.model))) return []
        return [[role, selected.providerId === value.id && value.protocol === 'openai-responses'
          ? { ...selected, temperature: null } : selected]]
      }))
      const saved = await request<WorkbenchSettingsView>(token, 'settings', { revision: settings.revision,
        settings: { providers, roles: selections }, ...(key ? { credential: { providerId: value.id, value: key } } : {}) })
      setSettings(saved); setRoles(saved.roles); selectProvider(saved.providers.find(item => item.id === value.id)!)
      setMessage('提供商已保存')
    })
  }
  const browseModels = () => {
    if (!settings || !providerKey) return
    void act(async () => {
      const ids = await request<string[]>(token, 'catalog', { revision: settings.revision, providerId: providerKey })
      setModelText(current => [...new Set([...current.split(/\s+/).filter(Boolean), ...ids])].join('\n'))
      setMessage('已读取 ' + ids.length + ' 个模型。保存后即可选择。')
    })
  }
  const updateRole = (name: WorkbenchRole, delta: Partial<RoleSelection>) =>
    setRoles(current => ({ ...current, [name]: { ...(current[name] ?? roleDefaults), ...delta } }))
  const saveRoles = (event: FormEvent) => {
    event.preventDefault()
    if (!settings) return
    void act(async () => {
      const saved = await request<WorkbenchSettingsView>(token, 'settings', { revision: settings.revision,
        settings: { providers: settings.providers, roles } })
      setSettings(saved); setRoles(saved.roles); setMessage('Agent 模型组合已保存')
    })
  }
  const freeze = (event: FormEvent) => {
    event.preventDefault()
    if (!settings) return
    void act(async () => {
      const draft = await request<WorkbenchRunView>(token, 'drafts',
        { revision: settings.revision, workspace, objective, maxRunTokens: budget })
      setActiveDraft(draft)
      updateDrafts(await request<WorkbenchRunView[]>(token, 'drafts'))
    })
  }
  const runApproved = (event: FormEvent) => {
    event.preventDefault()
    void act(async () => setBackground(await request<WorkbenchBackgroundView>(token, 'background', { objective })))
  }
  const runOrdinary = (event: FormEvent) => {
    event.preventDefault()
    void act(async () => {
      setBackground(await request<WorkbenchBackgroundView>(token, 'run', { workspace, objective }))
      setMessage('请在本地窗口确认本次运行的授权范围。')
    })
  }

  return <section className="workbench" aria-label="Coding 工作台">
    {settingsOpen ? <>
      <header className="workbench-heading"><h1>设置</h1><button className="refresh" onClick={closeSettings}>返回工作台</button></header>
      <div className="tabs" aria-label="设置类别">
        <button className={section === 'providers' ? 'selected' : ''} onClick={() => { setSection('providers'); setMessage(''); setError('') }}>模型提供商</button>
        <button className={section === 'agents' ? 'selected' : ''} onClick={() => { setSection('agents'); setMessage(''); setError('') }}>Agent 模型</button>
      </div>
      {section === 'providers' ? <div className="provider-settings">
        <div className="provider-list">
          <button className="refresh" disabled={busy} onClick={() => selectProvider(null)}>＋ 新增提供商</button>
          {settings?.providers.map(value => <button type="button" key={value.id} disabled={busy}
            className={providerKey === value.id ? 'provider-item selected' : 'provider-item'} onClick={() => selectProvider(value)}>
            <strong>{value.name}</strong><small>{value.enabled ? protocolName[value.protocol] : '已停用'}</small>
          </button>)}
        </div>
        <form onSubmit={saveProvider} className="workbench-fields">
          <label>显示名称<input required value={provider.name} onChange={e => setProvider({ ...provider, name: e.target.value })} /></label>
          <label>Provider ID<input required readOnly={providerKey !== null} pattern="[a-z][a-z0-9-]{0,63}" value={provider.id} onChange={e => setProvider({ ...provider, id: e.target.value })} /></label>
          <label className="full">API Base URL<input required type="url" placeholder="https://api.example.com/v1" value={provider.baseUrl} onChange={e => setProvider({ ...provider, baseUrl: e.target.value })} /></label>
          <label>API 协议<select value={provider.protocol} onChange={e => setProvider({ ...provider, protocol: e.target.value as WorkbenchProvider['protocol'] })}>
            {Object.entries(protocolName).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select></label>
          {provider.protocol === 'openai-compatible' && <label>输出限制参数<select value={provider.chatOutputLimit} onChange={e => setProvider({ ...provider, chatOutputLimit: e.target.value as WorkbenchProvider['chatOutputLimit'] })}>
            <option>max_completion_tokens</option><option>max_tokens</option>
          </select></label>}
          <label className="full">API Key<input ref={apiKey} type="password" autoComplete="new-password" placeholder={providerKey && settings?.credentialProviders.includes(providerKey) ? '已保存 · 留空保持原凭据' : '保存到 Windows 当前用户凭据保护'} /></label>
          <label className="full">模型 ID（每行一个）<textarea rows={5} spellCheck={false} value={modelText} onChange={e => setModelText(e.target.value)} /></label>
          <div className="full workbench-actions">
            <label className="checkbox"><input type="checkbox" checked={provider.enabled} onChange={e => setProvider({ ...provider, enabled: e.target.checked })} />启用</label>
            <button type="button" className="refresh" onClick={browseModels} disabled={busy || !providerKey || !settings?.credentialProviders.includes(providerKey)}>读取已保存端点的模型</button>
            <button type="submit" className="primary" disabled={busy || !settings}>保存提供商</button>
          </div>
        </form>
      </div> : <form onSubmit={saveRoles} className="workbench-fields role-form">
        {workbenchRoles.map(name => {
          const value = roles[name] ?? roleDefaults
          const selected = settings?.providers.find(item => item.id === value.providerId)
          return <fieldset key={name} className="workbench-fields"><legend>{title[name]}</legend>
            <label>Provider<select required value={value.providerId} onChange={e => updateRole(name, { providerId: e.target.value, model: '', temperature: null })}>
              <option value="">选择提供商</option>{settings?.providers.filter(item => item.enabled || item.id === value.providerId).map(item =>
                <option key={item.id} value={item.id} disabled={!item.enabled}>{item.name} · {protocolName[item.protocol]}</option>)}
            </select></label>
            <label>模型<select required value={value.model} onChange={e => updateRole(name, { model: e.target.value })}>
              <option value="">选择模型</option>{selected?.models.map(item => <option key={item}>{item}</option>)}
            </select></label>
            {selected?.protocol === 'openai-compatible' && <label>Temperature<input type="number" min="0" max="2" step="any" placeholder="Provider 默认" value={value.temperature ?? ''} onChange={e => updateRole(name, { temperature: e.target.value === '' ? null : Number(e.target.value) })} /></label>}
            {([['maxInputTokens', '输入 Token'], ['maxOutputTokens', '输出 Token'], ['maxTotalTokens', '角色总 Token']] as const).map(([field, label]) =>
              <label key={field}>{label}<input type="number" required min="1" max="2000000" value={value[field]} onChange={e => updateRole(name, { [field]: Number(e.target.value) })} /></label>)}
          </fieldset>
        })}
        <button className="primary full" disabled={busy || !settings}>保存模型组合</button>
      </form>}
    </> : <>
      <header className="workbench-heading"><h1>{activeDraft ? 'Coding 会话' : '新 Coding 会话'}</h1><span>{activeDraft ? '待授权草案' : '本地工作区'}</span></header>
      {activeDraft ? <div className="conversation">
        <article className="workbench-message"><span>Owner · 任务</span><p>{activeDraft.run.objective}</p></article>
        <article className="workbench-message workbench-draft"><h2>Run 配置已冻结</h2><p>{activeDraft.run.workspace}</p>
          <dl><div><dt>Run</dt><dd>{activeDraft.run.runId}</dd></div><div><dt>SHA256</dt><dd>{activeDraft.sha256}</dd></div></dl>
          {workbenchRoles.map(role => <p key={role}>{title[role]} · {activeDraft.run.roles[role].model} · {protocolName[activeDraft.run.roles[role].protocol]}</p>)}
          <p>Run 预算 {activeDraft.run.maxRunTokens.toLocaleString()} Token · 生产授权未签署</p>
          <p className="muted">正式执行需由可信 Consumer 接受该配置，再经过 Owner 签署与执行审批。</p>
          <button className="refresh" disabled={busy} onClick={() => void act(async () => {
            const value = await request<WorkbenchCheck>(token, `drafts/${activeDraft.run.runId}/verify`, {})
            setChecked({ id: activeDraft.run.runId, value })
          })}>验证双协议（离线）</button>
          {checked?.id === activeDraft.run.runId && <div className="check-result" role="status">
            <strong>{checked.value.status}</strong> · 真实模型请求 {checked.value.modelRequests}
            {checked.value.roles.map(row => <p key={row.role}>{title[row.role]} · {row.code}</p>)}
          </div>}
        </article>
      </div> : background && !background.ordinary ? <form className="composer" onSubmit={runApproved}>
        <label>任务<textarea required maxLength={16000} rows={5} value={objective} onChange={e => setObjective(e.target.value)} placeholder={background.objective} /></label>
        <p>{background.workspace}</p>
        <div className="workbench-actions">
          <button type="button" className="refresh" disabled={busy} onClick={() => setObjective(background.objective)}>使用本次授权任务</button>
          <button type="submit" className="primary" disabled={busy || background.status !== 'READY' || !objective.trim()}>运行</button>
        </div>
        <p role="status">{backgroundStatus[background.status]} · {background.runId}{background.code && ` · ${background.code}`}</p>
      </form> : <form className="composer" onSubmit={ordinary ? runOrdinary : freeze}>
        <label>工作区<input required value={workspace} onChange={e => setWorkspace(e.target.value)} placeholder="D:\\Projects\\your-project" /></label>
        <label>任务<textarea required maxLength={16000} rows={6} value={objective} onChange={e => setObjective(e.target.value)} placeholder="描述要修改的行为与验收条件" /></label>
        {ordinary ? <p className="muted">使用已接受的双模型 Runtime。项目文件与独立测试由 <code>causetrail-project.json</code> 声明。</p>
          : <div className="model-combination">{workbenchRoles.map(role => <button type="button" onClick={openSettings} key={role}>
            {title[role]} <b>{settings?.roles[role]?.model ?? '未配置'}</b></button>)}</div>}
        <div className="workbench-actions">{!ordinary && <label>Run Token 预算<input required type="number" min="1" max="2000000" value={budget} onChange={e => setBudget(Number(e.target.value))} /></label>}
          <button className="primary" disabled={busy || (ordinary
            ? ['AUTHORIZATION_REQUIRED', 'READY', 'RUNNING'].includes(background?.status ?? '')
            : !settings?.roles.SUPERVISOR || !settings?.roles.EXECUTOR)}>{ordinary ? '运行' : '准备 Run 草案'}</button>
        </div>
        {background?.ordinary && <p role="status">{backgroundStatus[background.status]} · {background.runId}{background.code && ` · ${background.code}`}</p>}
      </form>}
      {background?.status === 'RUNNING' && runProgress?.runId === background.runId && <section className="workbench-evidence-run" aria-live="polite">
        <strong>当前运行</strong>
        <p>{runProgress.sends} 次派发 · {runProgress.reportedTokens.toLocaleString()} 已报告 Token · {runProgress.unknownUsage} 次用量待确认 · {seconds(runProgress.elapsedMs)}</p>
        <ol>{[...runProgress.roles.map(row => [title[row.role], row.status, row.usage]), ...runProgress.operations.map(row => [row.kind, row.status])]
          .map((fields, i) => <li key={i}>{fields.join(' · ')}</li>)}</ol>
      </section>}
      {evidence && <WorkbenchEvidence value={evidence} />}
      <ExtendedEvaluation token={token} />
    </>}
    {error && <p role="alert" className="error">{error}</p>}
    {message && <p role="status" className="workbench-status">{message}</p>}
  </section>
}

function WorkbenchEvidence({ value }: { value: WorkbenchEvidenceView }) {
  if (!value.runs.length && !value.arms.length) return null
  return <section className="workbench-evidence" aria-label="已归档执行与评价">
    <h2>执行与验收</h2>
    {value.runs.map(run => <details key={run.runId} className="workbench-evidence-run">
      <summary><strong>{run.label}</strong><span>{run.status === 'PASS' ? '独立验收通过' : '已停止'} · {run.tokens ?? '用量未知'}{run.tokens !== null && ' Token'}</span></summary>
      <p className="muted"><code>{run.runId}</code> · {run.endedAt}</p>
      {run.reason && <p>失败证据 <code>{run.reason}</code></p>}
      {run.diagnosis && run.diagnosis !== run.reason && <p>修复起因 <code>{run.diagnosis}</code></p>}
      <dl>
        {run.roles.map(role => <div key={role.role}><dt>{title[role.role]}</dt><dd>{role.model} · {role.sends ?? '—'} 次 · {role.tokens ?? '—'} Token{role.durationMs !== null && ` · ${(role.durationMs / 1000).toFixed(2)} 秒`}</dd></div>)}
        <div><dt>Docker 退出码</dt><dd>{run.containers.length ? run.containers.join(' / ') : '暂无独立记录'}{run.checks !== null && ` · 行为检查 ${run.checks} 项`}</dd></div>
        {run.validation && <div><dt>独立 Validator</dt><dd>{[run.validation.compile, run.validation.behavior].filter(Boolean).join(' · ')}
          {run.validation.exit !== null && ` · 退出 ${run.validation.exit}`}</dd></div>}
        <div><dt>终态</dt><dd>{[run.formalAcceptance, run.checkpoint, run.coordinator].filter(Boolean).join(' · ')}</dd></div>
      </dl>
      {run.stages.length > 0 && <details><summary>阶段轨迹</summary><ol>{run.stages.map((stage, i) => <li key={i}><code>{stage}</code></li>)}</ol></details>}
      {run.changes.map(change => <details key={change.path}><summary>{change.path}</summary><pre>{change.diff || '差异不可展示'}</pre></details>)}
      {run.tools.length > 0 && <details><summary>工具轨迹</summary><ol>{run.tools.map((event, i) => <li key={event.startedAt + i}>
        <code>{event.kind}</code> {event.file} · {event.startedAt} → {event.endedAt}{event.exit !== null && ` · 退出 ${event.exit}`}
      </li>)}</ol></details>}
      <p className="muted">独立读回 SHA256 <code>{run.evidenceSha256}</code></p>
    </details>)}
    {value.arms.length > 0 && <details className="workbench-evidence-run">
      <summary><strong>E2 · 正式评价</strong><span>冻结评分</span></summary>
      <table><thead><tr><th>诊断臂</th><th>根因命中</th><th>证据引用</th><th>Token</th><th>未知</th></tr></thead><tbody>
        {value.arms.map(row => <tr key={row.arm}><th>{row.arm}</th><td>{row.matched}/{row.cases}</td><td>{row.citationMatches}/{row.citations}</td><td>{row.tokens}</td><td>{row.unknown}</td></tr>)}
      </tbody></table>
    </details>}
  </section>
}

const seconds = (ms: number | null) => ms === null ? '耗时未知' : `${(ms / 1000).toFixed(1)} 秒`
const ratio = (num: number, denom: number) => denom ? `${num}/${denom} · ${(num * 100 / denom).toFixed(1)}%` : '—'
const statuses: Record<string, string> = { VALIDATED: '协议通过', RESPONSE_REJECTED: '协议拒绝', TRANSPORT_FAILED: '传输失败',
  SEND_OUTCOME_UNKNOWN: '发送结果未知', RESPONSE_SECRET_REJECTED: '正文拦截', DISPATCH_RECORDED: '已记录派发',
  COLLECTING: '采集中', COLLECTED: '采集完成 · 待评分', SCORED: '独立评分完成',
  MATCH: '根因命中', MISMATCH: '根因未命中', ABSTAIN: '弃答', NOT_SCORABLE: '无根因评分' }
const groups: Record<string, string> = { ALL: '全量', PILOT: '预实验', FORMAL: '正式实验', VERIFIED_REFERENCE: '已验证根因',
  DESCRIPTIVE_ONLY: '描述性题', KNOWN_DEVELOPMENT_CASE: '规则开发', RESERVED_FOR_E2_RULES_ONLY: 'E2 规则预留',
  HISTORICAL_EXPOSURE_NOT_VERIFIED: '历史暴露未知' }

function ExtendedEvaluation({ token }: { token: string }) {
  const [progress, setProgress] = useState<WorkbenchExperimentProgress | null>(null)
  const [results, setResults] = useState<ExtendedExperimentResults | null>(null)
  const [group, setGroup] = useState(0)
  const [sample, setSample] = useState('sample-01')
  useEffect(() => {
    let current = true, timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      try {
        const value = await request<WorkbenchExperimentProgress | null>(token, 'experiment-progress')
        if (!current) return
        setProgress(value)
        if (value?.state === 'SCORED') {
          const final = await request<ExtendedExperimentResults | null>(token, 'experiment-results')
          if (current && final) { setResults(final); return }
        }
      } catch { /* Keep the last verified view while a local read is unavailable. */ }
      if (current) timer = setTimeout(refresh, 5000)
    }
    void refresh()
    return () => { current = false; clearTimeout(timer) }
  }, [token])
  if (!progress) return null
  const summary = results?.groups[group]
  const selected = results?.rows.filter(row => row.sample === sample) ?? []
  return <section className="workbench-evidence" aria-label="E2 Extended">
    <h2>E2 Extended · 全量诊断评价</h2>
    <div className="workbench-evidence-run" aria-live={progress.state === 'SCORED' ? 'off' : 'polite'}>
      <strong>{statuses[progress.state]}</strong>
      <p>已派发 {progress.attempts}/{progress.slots} · 完整响应 {progress.complete} · 发送结果未知 {progress.unknown}</p>
      <progress aria-label="派发覆盖" value={progress.attempts} max={progress.slots} />
      <p>{progress.reportedTokens.toLocaleString()} 已报告 Token · {progress.unknownUsage} 次用量未确认 · 观测耗时合计 {seconds(progress.latencyMs)}</p>
      {progress.state !== 'SCORED' && <p className="muted">派发总数含 {progress.carriedAttempts} 条承接记录，其余计数来自当前批次。</p>}
      {progress.last && <p className="muted">{progress.state === 'COLLECTING' ? '最近一次派发' : '最后一条'} · {progress.last.sample} / {progress.last.arm} · {statuses[progress.last.status] ?? progress.last.status}</p>}
    </div>
    {results && <>
      <details className="workbench-evidence-run" open>
        <summary><strong>数据集与分层指标</strong><span>{results.dataset.canonical} 道诊断题</span></summary>
        <p>{results.dataset.cases} 个 Case · {results.dataset.occurrences} 次记录 · {results.dataset.verified} 道已验证根因题 · {results.dataset.descriptive} 道描述性题</p>
        <label>分组<select value={group} onChange={event => setGroup(Number(event.target.value))}>
          {results.groups.map((row, i) => <option key={row.dimension + row.label} value={i}>{row.dimension} · {groups[row.label] ?? row.label}</option>)}
        </select></label>
        <div className="workbench-table"><table><thead><tr><th>臂</th><th>根因准确率</th><th>引用正确率</th><th>无支持假设</th>
          <th>弃答 / 协议拒绝</th><th>未知 / 拦截</th><th>Token / 用量未知</th><th>耗时合计</th></tr></thead><tbody>
          {summary?.arms.map(row => <tr key={row.arm}><th>{row.arm}</th><td>{ratio(row.matches, row.verified)}</td>
            <td>{ratio(row.correctCitations, row.citations)}</td><td>{ratio(row.unsupported, row.hypotheses)}</td>
            <td>{row.abstained} / {row.protocolFailures}</td><td>{row.unknown} / {row.suppressed}</td>
            <td>{row.reportedTokens.toLocaleString()} / {row.unknownUsage}</td><td>{seconds(row.latencyMs)}</td></tr>)}
        </tbody></table></div>
        <p className="muted">根因准确率以该分组全部已验证根因槽位为分母。描述性题按证据与假设评价。</p>
      </details>
      <details className="workbench-evidence-run">
        <summary><strong>逐案例诊断</strong><span>A / B / C</span></summary>
        <label>案例<select value={sample} onChange={event => setSample(event.target.value)}>
          {results.rows.filter(row => row.arm === 'A').map(row => <option key={row.sample} value={row.sample}>{row.sample} · {row.caseId}</option>)}
        </select></label>
        {selected[0] && <p>{selected[0].module} · {selected[0].category} · {groups[selected[0].cohort]} · {groups[selected[0].exposure]} · {groups[selected[0].referenceScope]}</p>}
        {selected.map(row => <details key={row.arm}><summary><strong>{row.arm}</strong> · {statuses[row.status] ?? row.status} · {statuses[row.root]}</summary>
          <p>{row.usage ? `${row.usage.total.toLocaleString()} Token` : '用量未知'} · {seconds(row.durationMs)} · 正确引用 {row.supportedCitations}/{row.citations} · 无支持假设 {row.unsupportedHypotheses}/{row.hypotheses}</p>
          {row.diagnosis && <>
            <p>首错 <code>{row.diagnosis.firstFailure}</code> · {row.diagnosis.references.join(', ') || '未引用证据'}</p>
            {row.diagnosis.hypotheses.length > 0 && <ol>{row.diagnosis.hypotheses.map((item, i) => <li key={i}>
              <p>{item.description}</p><p className="muted">支持 {item.supporting.join(', ') || '—'} · 反证 {item.opposing.join(', ') || '—'}</p>
            </li>)}</ol>}
            <details><summary>模型可见证据</summary><dl>{row.diagnosis.evidence.map(item => <div key={item.id}><dt><code>{item.id}</code></dt><dd>{item.observation || '内容受保护'}</dd></div>)}</dl></details>
          </>}
        </details>)}
      </details>
    </>}
  </section>
}
