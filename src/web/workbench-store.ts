import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { ResolvedWorkbenchRole, WorkbenchProvider, WorkbenchRole, WorkbenchRun, WorkbenchRunView, WorkbenchSettingsView } from './workbench-contract.js'

const providerId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)
const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,159}$/)
const tokens = z.number().int().min(1).max(2_000_000)
const role = z.object({ providerId, model: modelId, temperature: z.number().min(0).max(2).nullable(),
  maxInputTokens: tokens, maxOutputTokens: tokens, maxTotalTokens: tokens }).strict()
const provider = z.object({ id: providerId, name: z.string().trim().min(1).max(96),
  baseUrl: z.string().max(512).transform(value => {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.href.includes('%')) {
      throw new Error('WORKBENCH_HTTPS_BASE_URL_REQUIRED')
    }
    return url.href.replace(/\/+$/, '')
  }), protocol: z.enum(['openai-responses', 'openai-compatible']), enabled: z.boolean(),
  models: z.array(modelId).max(512).refine(models => new Set(models).size === models.length),
  chatOutputLimit: z.enum(['max_tokens', 'max_completion_tokens']) }).strict()
const settings = z.object({ providers: z.array(provider).max(64),
  roles: z.object({ SUPERVISOR: role.optional(), EXECUTOR: role.optional() }).strict() }).strict()
const state = settings.extend({ revision: z.string().uuid(),
  protectedCredentials: z.record(providerId, z.string().regex(/^[a-zA-Z0-9+/=]+$/).max(16384)) }).strict()
const revision = z.string().uuid()
const update = z.object({ revision, settings,
  credential: z.object({ providerId, value: z.string().regex(/^[\x21-\x7e]{1,2048}$/) }).strict().optional() }).strict()
const draftInput = z.object({ revision, workspace: z.string().trim().min(1).max(1024),
  objective: z.string().trim().min(1).max(16000), maxRunTokens: tokens }).strict()
const access = z.object({ revision, providerId }).strict()
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const runIdPattern = /^[a-f0-9]{32}$/
export interface WorkbenchCredentials { protect(value: string, scope: string): string; unprotect(value: string, scope: string): string }

export function windowsWorkbenchCredentials(): WorkbenchCredentials {
  if (process.platform !== 'win32') throw new Error('WORKBENCH_WINDOWS_REQUIRED')
  const winps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    try {
      Add-Type -AssemblyName System.Security
      $packet = [Console]::In.ReadToEnd() | ConvertFrom-Json
      $entropy = [Convert]::FromBase64String($packet.scope)
      $value = [Convert]::FromBase64String($packet.value)
      $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
      if ($packet.protect) {
        $result = [Security.Cryptography.ProtectedData]::Protect($value, $entropy, $scope)
      } else {
        $result = [Security.Cryptography.ProtectedData]::Unprotect($value, $entropy, $scope)
      }
      [Console]::Out.Write([Convert]::ToBase64String($result))
    } catch { exit 1 }
  `
  const execute = (protect: boolean, value: string, scope: string) => {
    try {
      const input = JSON.stringify({ protect, scope: Buffer.from(scope, 'utf8').toString('base64'),
        value: protect ? Buffer.from(value, 'utf8').toString('base64') : value })
      const result = execFileSync(winps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { input, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 32768, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
      if (!/^[a-zA-Z0-9+/=]+$/.test(result)) throw new Error('DPAPI_RESULT_INVALID')
      return protect ? result : Buffer.from(result, 'base64').toString('utf8')
    } catch { throw new Error('WORKBENCH_CREDENTIAL_STORE_UNAVAILABLE') }
  }
  return { protect: (value, scope) => execute(true, value, scope), unprotect: (value, scope) => execute(false, value, scope) }
}

const credentialScope = (p: WorkbenchProvider) => JSON.stringify(['CauseTrail.Workbench.Provider', p.id, p.baseUrl, p.protocol])
const versionedBase = (url: string) => new URL(url).pathname.endsWith('/v1') ? url : url + '/v1'

export class WorkbenchStore {
  private pending: Promise<unknown> = Promise.resolve()
  private readonly initial = { revision: randomUUID(), providers: [], roles: {}, protectedCredentials: {} }
  constructor(private readonly root: string, private readonly credentials: WorkbenchCredentials, private readonly transport: typeof fetch = fetch) {}

  private async load() {
    const file = path.join(this.root, 'settings.json')
    try {
      const entry = await lstat(file)
      if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 2 * 1024 * 1024) throw new Error('WORKBENCH_SETTINGS_INVALID')
      return state.parse(JSON.parse(await readFile(file, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return state.parse(this.initial)
    }
  }

  private view({ protectedCredentials, ...settings }: z.infer<typeof state>): WorkbenchSettingsView {
    return { ...settings, credentialProviders: Object.keys(protectedCredentials).sort() }
  }

  read = async () => this.view(await this.load())

  save(raw: unknown) {
    const next = this.pending.then(async () => {
      const input = update.parse(raw)
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      const lockPath = path.join(this.root, 'settings.lock')
      let lock
      try { lock = await open(lockPath, 'wx', 0o600) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('WORKBENCH_SETTINGS_CHANGED')
        throw error
      }
      try { return await this.writeSettings(input) }
      finally { await lock.close(); await unlink(lockPath) }
    })
    this.pending = next.catch(() => {})
    return next
  }

  private async writeSettings(input: z.infer<typeof update>) {
    const current = await this.load()
    if (input.revision !== current.revision) throw new Error('WORKBENCH_SETTINGS_CHANGED')
    const providers = new Map(input.settings.providers.map(item => [item.id, item]))
    if (providers.size !== input.settings.providers.length) throw new Error('WORKBENCH_DUPLICATE_PROVIDER')
    for (const item of Object.values(input.settings.roles)) {
      const selected = providers.get(item.providerId)
      if (!selected?.models.includes(item.model) || (selected.protocol === 'openai-responses' && item.temperature !== null)
        || item.maxTotalTokens < item.maxInputTokens + item.maxOutputTokens) throw new Error('WORKBENCH_ROLE_INVALID')
    }
    const protectedCredentials: Record<string, string> = Object.create(null)
    for (const old of current.providers) {
      const updated = providers.get(old.id)
      if (updated && credentialScope(old) === credentialScope(updated) && Object.hasOwn(current.protectedCredentials, old.id)) {
        protectedCredentials[old.id] = current.protectedCredentials[old.id]
      }
    }
    if (input.credential) {
      const selected = providers.get(input.credential.providerId)
      if (!selected) throw new Error('WORKBENCH_PROVIDER_REQUIRED')
      if (JSON.stringify(input.settings).includes(input.credential.value)) throw new Error('WORKBENCH_CREDENTIAL_IN_SETTINGS')
      protectedCredentials[selected.id] = this.credentials.protect(input.credential.value, credentialScope(selected))
    }
    const value = state.parse({ ...input.settings, revision: randomUUID(), protectedCredentials })
    const temp = path.join(this.root, randomUUID() + '.tmp')
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    try { await rename(temp, path.join(this.root, 'settings.json')) }
    catch (error) { await unlink(temp).catch(() => {}); throw error }
    return this.view(value)
  }

  async discover(raw: unknown) {
    const input = access.parse(raw), current = await this.load()
    if (input.revision !== current.revision) throw new Error('WORKBENCH_SETTINGS_CHANGED')
    const selected = current.providers.find(item => item.id === input.providerId && item.enabled)
    if (!selected || !Object.hasOwn(current.protectedCredentials, selected.id)) throw new Error('WORKBENCH_CATALOG_CREDENTIAL_REQUIRED')
    const credential = this.credentials.unprotect(current.protectedCredentials[selected.id], credentialScope(selected))
    if (!/^[\x21-\x7e]{1,2048}$/.test(credential)) throw new Error('WORKBENCH_CATALOG_CREDENTIAL_REQUIRED')
    const response = await this.transport(versionedBase(selected.baseUrl) + '/models', { method: 'GET', redirect: 'error',
      headers: { Authorization: 'Bearer ' + credential, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) })
    if (!response.ok || !response.body) throw new Error('WORKBENCH_CATALOG_UNAVAILABLE')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > 512 * 1024) throw new Error('WORKBENCH_CATALOG_INVALID')
        chunks.push(part.value)
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { data?: { id?: unknown }[] }
    if (!Array.isArray(value?.data)) throw new Error('WORKBENCH_CATALOG_INVALID')
    return [...new Set(value.data.map(entry => entry?.id).filter((id): id is string =>
      typeof id === 'string' && !id.includes(credential) && modelId.safeParse(id).success))].slice(0, 512)
  }

  async freeze(raw: unknown): Promise<WorkbenchRunView> {
    const input = draftInput.parse(raw), current = await this.load()
    if (input.revision !== current.revision) throw new Error('WORKBENCH_SETTINGS_CHANGED')
    if (!path.isAbsolute(input.workspace)) throw new Error('WORKBENCH_ABSOLUTE_WORKSPACE_REQUIRED')
    const workspace = path.normalize(input.workspace), entry = await lstat(workspace)
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('WORKBENCH_WORKSPACE_UNAVAILABLE')
    const resolve = (name: WorkbenchRole): ResolvedWorkbenchRole => {
      const selection = current.roles[name]
      const item = current.providers.find(value => value.enabled && value.id === selection?.providerId)
      if (!selection || !item?.models.includes(selection.model)) throw new Error('WORKBENCH_ROLE_UNAVAILABLE')
      const responses = item.protocol === 'openai-responses'
      return { ...selection, baseUrl: item.baseUrl, endpoint: versionedBase(item.baseUrl) + (responses ? '/responses' : '/chat/completions'),
        protocol: item.protocol, outputLimitParameter: responses ? 'max_output_tokens' : item.chatOutputLimit,
        usageFormat: responses ? 'RESPONSES' : 'PROMPT_COMPLETION' }
    }
    const roles = { SUPERVISOR: resolve('SUPERVISOR'), EXECUTOR: resolve('EXECUTOR') }
    const reserved = Object.values(roles).reduce((sum, selection) => sum + selection.maxInputTokens + selection.maxOutputTokens, 0)
    if (reserved > input.maxRunTokens) throw new Error('WORKBENCH_RUN_BUDGET_TOO_SMALL')
    const runId = randomUUID().replaceAll('-', '')
    const run: WorkbenchRun = { schema: 'causetrail.workbench-run-draft.v1', taskId: randomUUID(), runId, workspace, objective: input.objective,
      createdAt: new Date().toISOString(), roles, maxRunTokens: input.maxRunTokens, maxRequestsPerRole: 1, automaticRetries: 0, approved: false }
    const directory = path.join(this.root, 'drafts')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const bytes = JSON.stringify(run, null, 2) + '\n'
    const digest = sha256(bytes)
    await writeFile(path.join(directory, runId + '-' + digest + '.json'), bytes, { flag: 'wx', mode: 0o600 })
    return { run, sha256: digest }
  }

  async drafts(): Promise<WorkbenchRunView[]> {
    const files = await readdir(path.join(this.root, 'drafts')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const found = []
    for (const filename of files.filter(value => /^[a-f0-9]{32}-[a-f0-9]{64}\.json$/.test(value)).slice(0, 1024)) {
      const [runId, digest] = filename.slice(0, -5).split('-')
      const file = path.join(this.root, 'drafts', filename), entry = await lstat(file)
      if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 65536) continue
      const bytes = await readFile(file)
      if (sha256(bytes) !== digest) continue
      const run = JSON.parse(bytes.toString('utf8')) as WorkbenchRun
      if (run.schema === 'causetrail.workbench-run-draft.v1' && run.runId === runId && run.approved === false) found.push({ run, sha256: digest })
    }
    return found.sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt)).slice(0, 100)
  }

  async draft(id: string) {
    if (!runIdPattern.test(id)) throw new Error('WORKBENCH_DRAFT_NOT_FOUND')
    const found = (await this.drafts()).find(item => item.run.runId === id)
    if (!found) throw new Error('WORKBENCH_DRAFT_NOT_FOUND')
    return found
  }
}
