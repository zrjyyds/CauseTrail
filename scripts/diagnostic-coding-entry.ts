import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { diagnosticSourcePins, verifyDiagnosticPreparation } from '../src/web/diagnostic-entry-preparation.js'
import { withRunDiagnostics } from '../src/runtime/provider/diagnostic-observation.js'
import { ControlledRunDiagnostics } from '../src/web/controlled-run-diagnostics.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export async function observeCodingOperation<Value extends { status: string }>(options: { outputsRoot: string; identity: { taskId: string; runId: string }; mode: 'OFFLINE_SSE_FIXTURE' | 'LIVE_TEST_ONLY'; observeProcessExit?: boolean }, operation: () => Promise<Value>) {
  const diagnostics = new ControlledRunDiagnostics({ ...options, runKind: 'CODING_TRIAL' })
  try {
    const result = await withRunDiagnostics(diagnostics.observer, operation)
    return { result, diagnostic: diagnostics.finish(result.status === 'TASK_COMPLETED' ? 'SUCCEEDED' : 'FAILED') }
  } catch (error) {
    diagnostics.record({ stage: 'ENTRY', phase: 'ENTRY_REJECTED', code: 'ENTRY_REJECTED' })
    diagnostics.finish('FAILED')
    throw error
  }
}
async function child(args: string[], config?: string) {
  const processChild = spawn(process.execPath, ['--import', 'tsx', ...(config ? ['--import', new URL('./diagnostic-entry-bootstrap.ts', import.meta.url).href] : []),
    path.join(root, 'scripts/run-real-model-coding-trial.ts'), ...args], { cwd: root, stdio: 'inherit', env: { ...process.env,
    ...(config ? { CAUSETRAIL_DIAGNOSTIC_ENTRY_CONFIG: config } : {}) } })
  return new Promise<number>((resolve, reject) => { processChild.once('error', reject); processChild.once('exit', code => resolve(code ?? 1)) })
}
async function cli(args: string[]) {
  if (args[0] === '--prepare' && args.length === 3) {
    const directory = path.resolve(args[1]), outputsRoot = path.resolve(args[2])
    await mkdir(directory)
    if (await child(['prepare', directory]) !== 0) throw new Error('CODING_PREPARATION_FAILED')
    await writeFile(path.join(directory, 'diagnostic-v3-preparation.json'), JSON.stringify({ version: 3, kind: 'CODING',
      sourceEntry: 'scripts/run-real-model-coding-trial.ts', outputsRoot, manifestSha256: sha(await readFile(path.join(directory, 'freeze.json'))),
      taskSha256: sha(await readFile(path.join(directory, 'task.json'))), sourcePins: await diagnosticSourcePins() }), { flag: 'wx' })
    return
  }
  if (args.length !== 3 || args[0] !== '--live' || args[2] !== '--approve-paid-trial') throw new Error('EXPLICIT_MODE_AND_APPROVAL_REQUIRED')
  const preparation = path.resolve(args[1]), { manifest, metadata } = await verifyDiagnosticPreparation(preparation)
  if (metadata.kind !== 'CODING') throw new Error('NEW_CODING_PREPARATION_REQUIRED')
  const config = path.join(preparation, `diagnostic-entry-${randomUUID()}.json`)
  await writeFile(config, JSON.stringify({ preparation, outputsRoot: metadata.outputsRoot, taskId: manifest.taskId, runId: manifest.runId }), { flag: 'wx' })
  process.exitCode = await child(['live', preparation], config)
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await cli(process.argv.slice(2)).catch(() => { console.error('DIAGNOSTIC_V3_CODING_ENTRY_REJECTED_NO_RETRY'); process.exitCode = 1 })
}
