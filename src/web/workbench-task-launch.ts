import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { genericTSProjectSchema } from '../multi-agent/generic-ts-validator.js'
import { validateTrialProjectPaths } from '../multi-agent/real-model-coding-trial-v1.js'
import { openWorkbenchBackground, type WorkbenchBackground } from './workbench-background.js'

const exec = promisify(execFile)
const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex')
const tsPath = /^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.ts$/
const request = z.object({ workspace: z.string().trim().min(1).max(1024), objective: z.string().trim().min(1).max(4000) }).strict()
const descriptor = z.object({ files: z.array(z.string().regex(tsPath)).min(1).max(16), project: genericTSProjectSchema }).strict()
const hash = z.string().regex(/^[a-f0-9]{64}$/)

function read(filename: string, bound: number) {
  const before = lstatSync(filename)
  if (!before.isFile() || before.nlink !== 1 || before.size > bound || realpathSync(filename) !== filename) throw new Error('WORKBENCH_PROJECT_FILE_REJECTED')
  const bytes = readFileSync(filename), after = lstatSync(filename)
  if (before.ino !== after.ino || before.size !== bytes.length || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error('WORKBENCH_PROJECT_FILE_CHANGED')
  }
  return bytes
}

export function freezeWorkbenchProject(raw: unknown) {
  const { workspace, objective } = request.parse(raw)
  if (!path.isAbsolute(workspace) || path.resolve(workspace) !== workspace || realpathSync(workspace) !== workspace) {
    throw new Error('WORKBENCH_ABSOLUTE_WORKSPACE_REQUIRED')
  }
  const spec = descriptor.parse(JSON.parse(read(path.join(workspace, 'causetrail-project.json'), 65536).toString('utf8')))
  const files = validateTrialProjectPaths(spec.files)
  if (!files.includes(spec.project.entry)) throw new Error('WORKBENCH_PROJECT_ENTRY_REJECTED')
  const initialFiles = Object.fromEntries(files.map(file => {
    const bytes = read(path.join(workspace, file), 32768)
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (source.includes('\0') || /\b(?:sk-|ghp_|eyJ)[\w.-]{8,}|\bBearer\s+\S{6,}|-----BEGIN .*PRIVATE KEY-----/i.test(source)) {
      throw new Error('WORKBENCH_PROJECT_FILE_REJECTED')
    }
    return [file, source]
  }))
  return { schema: 'causetrail.workbench-project-task.v1', workspace, objective, project: spec.project, initialFiles }
}

export function openOrdinaryWorkbench(source: string, outputs: string) {
  let active: WorkbenchBackground | undefined, preparing = false, approvalPid: number | undefined
  const approvalRunning = () => {
    if (!approvalPid) return false
    try { return process.kill(approvalPid, 0) } catch { return false }
  }
  const view = () => {
    const state = active?.view()
    if (!state) return null
    if (['AUTHORIZATION_REQUIRED', 'READY'].includes(state.status) && approvalPid && !approvalRunning()) {
      return { ...state, ordinary: true, status: 'BLOCKED' as const, code: 'WORKBENCH_APPROVAL_PROCESS_ENDED' }
    }
    return { ...state, ordinary: true }
  }
  return {
    view,
    async run(raw: unknown) {
      if (process.platform !== 'win32' || !process.env.SystemRoot || !process.env.LOCALAPPDATA) throw new Error('WORKBENCH_NATIVE_OWNER_REQUIRED')
      if (preparing || ['READY', 'RUNNING', 'AUTHORIZATION_REQUIRED'].includes(view()?.status ?? '')) throw new Error('WORKBENCH_RUN_IN_PROGRESS')
      preparing = true
      try {
        const task = freezeWorkbenchProject(raw)
        const id = randomUUID().replaceAll('-', '')
        const staging = path.join(outputs, 'workbench-task-' + id)
        const directory = path.join(outputs, 'causetrail-p2-3-final-workbench-' + id)
        mkdirSync(staging)
        const input = path.join(staging, 'TASK.json')
        const taskBytes = Buffer.from(JSON.stringify(task))
        writeFileSync(input, taskBytes, { flag: 'wx', mode: 0o600 })
        const { stdout } = await exec(process.execPath, [path.join(source, 'scripts/prepare-causetrail-experiment-run.mjs'), directory, input],
          { cwd: source, windowsHide: true, timeout: 150000, maxBuffer: 262144 })
        const ready = z.object({ status: z.literal('READY_FOR_OWNER_APPROVAL'), runId: z.string().regex(/^[a-f0-9]{32}$/),
          attemptId: z.string(), entry: z.string(), entrySha256: hash, requestSha256: hash, taskSha256: hash })
          .parse(JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!))
        if (ready.taskSha256 !== sha(taskBytes) || ready.entry !== path.join(directory, 'RUN_APPROVED_TASK.cmd')
          || sha(read(ready.entry, 32768)) !== ready.entrySha256) throw new Error('WORKBENCH_LAUNCH_ENTRY_REJECTED')
        const indexPath = path.join(directory, 'grant-request', 'REQUEST_INDEX.json')
        const index = read(indexPath, 65536)
        if (sha(index) !== ready.requestSha256) throw new Error('WORKBENCH_LAUNCH_REQUEST_REJECTED')
        const { expiresAt } = JSON.parse(index.toString('utf8'))
        const config = JSON.parse(read(path.join(directory, 'HANDOFF_INPUTS.json'), 131072).toString('utf8'))
        const dispatcher = path.join(directory, 'Frozen-Run-Dispatch.mjs')
        const profile = path.join(directory, 'WORKBENCH_TASK.json')
        const bytes = Buffer.from(JSON.stringify({ schema: 'causetrail.workbench-background.v1', runId: ready.runId,
          attemptId: ready.attemptId, objective: task.objective, workspace: task.workspace, expiresAt,
          node: { path: config.node.path, sha256: config.node.sha256 }, dispatcher: { path: dispatcher, sha256: sha(read(dispatcher, 131072)) },
          request: { path: indexPath, sha256: ready.requestSha256 } }))
        writeFileSync(profile, bytes, { flag: 'wx' })
        const bound = openWorkbenchBackground(profile, sha(bytes), approvalRunning)
        const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const command = Buffer.from("$ErrorActionPreference='Stop'; $p=Start-Process -FilePath $env:CAUSETRAIL_APPROVAL_CMD -WindowStyle Normal -PassThru; [Console]::WriteLine($p.Id)", 'utf16le').toString('base64')
        const launched = await exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], { windowsHide: true, timeout: 15000,
          env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, LOCALAPPDATA: process.env.LOCALAPPDATA,
            CAUSETRAIL_APPROVAL_CMD: ready.entry } })
        active = bound
        approvalPid = /^\d+$/.test(launched.stdout.trim()) ? Number(launched.stdout.trim()) : undefined
        return view()
      } finally { preparing = false }
    },
  }
}
