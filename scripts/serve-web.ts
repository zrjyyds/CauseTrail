import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HistoryStore } from '../src/web/history-store.js'
import { startWebConsole } from '../src/web/server.js'
import { startWorkbenchConsole } from '../src/web/workbench-server.js'
import { WorkbenchStore, windowsWorkbenchCredentials } from '../src/web/workbench-store.js'
import { openWorkbenchBackground } from '../src/web/workbench-background.js'
import { openOrdinaryWorkbench } from '../src/web/workbench-task-launch.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const desktop = process.argv.includes('--desktop')
const noOpen = process.argv.includes('--no-open')
const args = process.argv.slice(2).filter(value => value !== '--desktop' && value !== '--no-open')
const allowed = new Set(['--port', '--outputs', '--windows-controller', '--diagnosis-results', '--workbench-data',
  '--background-run', '--background-sha256'])
const values = new Map<string, string>()
for (let index = 0; index < args.length; index += 2) {
  if (!allowed.has(args[index]) || !args[index + 1] || values.has(args[index])) throw new Error('Usage: npm run web -- [--desktop] [--background-run PATH --background-sha256 SHA256]')
  values.set(args[index], args[index + 1])
}
const port = Number(values.get('--port') ?? (desktop ? '0' : '4317'))
if (!Number.isInteger(port) || (port < 1024 && !(desktop && port === 0)) || port > 65535) throw new Error('PORT_MUST_BE_1024_TO_65535')
try {
  const data = values.get('--workbench-data') ?? (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'CauseTrail', 'workbench'))
  const backgroundFile = values.get('--background-run'), backgroundDigest = values.get('--background-sha256')
  if ((backgroundFile || backgroundDigest) && (!desktop || !backgroundFile || !backgroundDigest)) throw new Error('WORKBENCH_BACKGROUND_BINDING_REQUIRED')
  const background = backgroundFile && backgroundDigest ? openWorkbenchBackground(backgroundFile, backgroundDigest) : undefined
  const outputs = path.resolve(values.get('--outputs') ?? path.join(root, '..', 'outputs'))
  const ordinary = desktop && !background && process.platform === 'win32' && outputs === path.resolve(root, '..', 'outputs')
    ? openOrdinaryWorkbench(path.resolve(root), outputs) : undefined
  const workbench = desktop && data ? { store: new WorkbenchStore(path.resolve(data), windowsWorkbenchCredentials()),
    accessToken: randomBytes(32).toString('hex'), background, ordinary } : undefined
  if (desktop && !workbench) throw new Error('WORKBENCH_DATA_PATH_REQUIRED')
  const edge = path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  if (desktop && !noOpen && !existsSync(edge)) throw new Error('WORKBENCH_EDGE_NOT_FOUND')
  const config = { port, distRoot: path.join(root, 'web', 'dist'),
    store: new HistoryStore(outputs,
      path.resolve(values.get('--windows-controller') ?? 'C:\\MiniCodeValidatorE2ETest\\controller'),
      values.has('--diagnosis-results') ? path.resolve(values.get('--diagnosis-results')!) : undefined) }
  const app = workbench ? await startWorkbenchConsole({ ...config, workbench }) : await startWebConsole(config)
  if (workbench) {
    const url = `${app.url}/#workbench=${workbench.accessToken}`
    if (noOpen) console.log(url)
    else {
      const window = spawn(edge, ['--app=' + url], { stdio: 'ignore', windowsHide: true })
      window.once('error', () => { console.error('WORKBENCH_WINDOW_FAILED'); process.exitCode = 1; stop() })
      window.unref()
      console.log('CauseTrail Coding Workbench\nStop: Ctrl+C')
    }
  } else console.log(`MiniCode Evidence Console: ${app.url}\nREAD_ONLY / snapshot polling / no model requests\nStop: Ctrl+C`)
  let stopping = false
  const stop = () => { if (!stopping) { stopping = true; void app.close().catch(() => { process.exitCode = 1 }) } }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
} catch {
  console.error('WEB_START_FAILED: build with npm run web:build; check port and history directory access. No task was started.')
  process.exitCode = 1
}
