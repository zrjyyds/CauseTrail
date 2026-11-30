import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { WorkbenchBackgroundView } from './workbench-contract.js'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const pin = z.object({ path: z.string(), sha256: digest }).strict()
const configSchema = z.object({ schema: z.literal('causetrail.workbench-background.v1'), runId: z.string().regex(/^[a-f0-9]{32}$/),
  attemptId: z.string(), objective: z.string().min(1).max(16000), workspace: z.string(), expiresAt: z.iso.datetime(),
  node: pin, dispatcher: pin, request: pin }).strict()
const startSchema = z.object({ objective: z.string().min(1).max(16000) }).strict()
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const samePath = (target: string) => path.isAbsolute(target) && path.resolve(target) === target
const exec = promisify(execFile)

function read(filename: string, limit: number): Buffer {
  const before = lstatSync(filename)
  if (!samePath(filename) || !before.isFile() || before.nlink !== 1 || before.size > limit
    || realpathSync(filename) !== filename) throw new Error('WORKBENCH_BACKGROUND_FILE_REJECTED')
  const bytes = readFileSync(filename), after = lstatSync(filename)
  if (bytes.length !== before.size || before.ino !== after.ino || before.dev !== after.dev
    || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('WORKBENCH_BACKGROUND_FILE_CHANGED')
  return bytes
}

export type WorkbenchBackground = { view(): WorkbenchBackgroundView; start(raw: unknown): Promise<WorkbenchBackgroundView> }

/** This is a launch selection for a single signed request. It has no signing or credential access. */
export function openWorkbenchBackground(filename: string, expectedSha256: string, externalRunning?: () => boolean): WorkbenchBackground {
  const bytes = read(filename, 32768)
  if (sha(bytes) !== expectedSha256) throw new Error('WORKBENCH_BACKGROUND_BINDING_REJECTED')
  const config = configSchema.parse(JSON.parse(bytes.toString('utf8'))), directory = path.dirname(filename)
  if (config.dispatcher.path !== path.join(directory, 'Frozen-Run-Dispatch.mjs')
    || config.request.path !== path.join(directory, 'grant-request', 'REQUEST_INDEX.json') || !samePath(config.workspace)) {
    throw new Error('WORKBENCH_BACKGROUND_PATH_REJECTED')
  }
  const review = path.join(directory, 'owner-workflow-evidence', 'RUN_READBACK.json')
  const workflow = path.join(directory, 'owner-one-click-evidence')
  const approved = path.join(directory, 'signed-grants', 'BACKGROUND_APPROVAL.json')
  const revoked = path.join(directory, 'BACKGROUND_REVOKED.json')
  const { runId, attemptId, objective, workspace, expiresAt } = config
  const verifyPins = () => {
    for (const row of [config.node, config.dispatcher, config.request]) {
      if (sha(read(row.path, 128 * 1024 * 1024)) !== row.sha256) throw new Error('WORKBENCH_BACKGROUND_PIN_REJECTED')
    }
  }
  let pending = false, attempted = false, exited = false, unknown = false
  const view = (): WorkbenchBackgroundView => {
    const base = { runId, attemptId, objective, workspace, expiresAt }
    try {
      for (const state of ['PASS', 'BLOCKED'] as const) {
        const terminal = path.join(workflow, 'terminal.' + state + '.json')
        if (!existsSync(terminal)) continue
        const row = JSON.parse(read(terminal, 65536).toString('utf8'))
        if (row.runId !== runId || row.attemptId !== attemptId || row.state !== state
          || row.requestSha256 !== config.request.sha256) return { ...base, status: 'NOT_VERIFIED' }
        if (state === 'BLOCKED') return { ...base, status: 'BLOCKED',
          ...(typeof row.firstError === 'string' && /^[A-Z][A-Z0-9_]{1,180}$/.test(row.firstError) && { code: row.firstError }) }
        const evidence = read(review, 1024 * 1024), result = JSON.parse(evidence.toString('utf8'))
        return { ...base, status: row.readback?.path === review && row.readback.sha256 === sha(evidence)
          && result.runId === runId && result.attemptId === attemptId
          && result.status === 'PASS' && result.formalAcceptance === 'PASS' ? 'PASS' : 'NOT_VERIFIED' }
      }
      if (unknown || exited) return { ...base, status: 'NOT_VERIFIED' }
      if (pending || attempted || existsSync(workflow) && externalRunning?.()) return { ...base, status: 'RUNNING' }
      if (existsSync(workflow)) return { ...base, status: 'NOT_VERIFIED' }
      if (existsSync(revoked)) return { ...base, status: 'BLOCKED', code: 'WORKBENCH_BACKGROUND_REVOKED' }
      if (!existsSync(approved) || Date.parse(expiresAt) - Date.now() < 3600000) return { ...base, status: 'AUTHORIZATION_REQUIRED' }
      return { ...base, status: 'READY' }
    } catch { return { ...base, status: 'NOT_VERIFIED' } }
  }
  return Object.freeze({ view, async start(raw) {
    const input = startSchema.parse(raw)
    if (input.objective.trim() !== objective) throw new Error('WORKBENCH_BACKGROUND_SCOPE_REJECTED')
    if (view().status !== 'READY') throw new Error('WORKBENCH_BACKGROUND_AUTHORIZATION_REQUIRED')
    pending = true
    const options = { cwd: directory, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, LOCALAPPDATA: process.env.LOCALAPPDATA } }
    try {
      verifyPins()
      const { stdout } = await exec(config.node.path, [config.dispatcher.path, 'verify-background', config.request.sha256],
        { ...options, timeout: 25000, maxBuffer: 65536 })
      const accepted = JSON.parse(stdout)
      if (accepted.status !== 'BACKGROUND_APPROVED' || accepted.runId !== runId
        || accepted.requestSha256 !== config.request.sha256) throw new Error('WORKBENCH_BACKGROUND_AUTHORIZATION_REQUIRED')
      verifyPins()
      const child = spawn(config.node.path, [config.dispatcher.path, 'workflow-background', config.request.sha256],
        { ...options, stdio: 'ignore' })
      attempted = true
      child.once('error', () => { unknown = true })
      child.once('close', () => { exited = true })
      child.unref()
    } catch { throw new Error('WORKBENCH_BACKGROUND_AUTHORIZATION_REQUIRED') }
    finally { pending = false }
    return view()
  } })
}
