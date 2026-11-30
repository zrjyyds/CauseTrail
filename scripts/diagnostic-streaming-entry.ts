import { randomUUID, createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareTrial, runOfflineTrial, localFixture } from './prepare-real-streaming-trial.js'
import { ControlledRunDiagnostics } from '../src/web/controlled-run-diagnostics.js'
import { withRunDiagnostics } from '../src/runtime/provider/diagnostic-observation.js'
import { verifyDiagnosticPreparation } from '../src/web/diagnostic-entry-preparation.js'
import { diagnosticStreamingFixture, diagnosticFaults, type DiagnosticFault } from './diagnostic-streaming-fixture.js'
export { verifyDiagnosticPreparation } from '../src/web/diagnostic-entry-preparation.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const marker = 'diagnostic-v3-preparation.json'
export async function prepareDiagnosticTrial(directory: string, outputsRoot: string) {
  const manifest = await prepareTrial(directory)
  await writeFile(path.join(directory, marker), JSON.stringify({ version: 3, kind: 'STREAMING', sourceEntry: 'scripts/prepare-real-streaming-trial.ts',
    manifestSha256: sha(await readFile(path.join(directory, 'frozen-trial.json'))), outputsRoot: path.resolve(outputsRoot) }, null, 2), { flag: 'wx' })
  const escapedRoot = root.replaceAll("'", "''"), escaped = directory.replaceAll("'", "''")
  for (const mode of ['PRECHECK', 'LIVE']) {
    const script = `param(${mode === 'LIVE' ? '[switch]$ApprovePaidTrial' : ''})\n$ErrorActionPreference='Stop'\nSet-Location -LiteralPath '${escapedRoot}'\n${mode === 'LIVE' ? "if (-not $ApprovePaidTrial) { throw 'LIVE_EXPLICIT_APPROVAL_REQUIRED' }\n" : ''}node --import tsx scripts/diagnostic-streaming-entry.ts --mode ${mode} --preparation '${escaped}'${mode === 'LIVE' ? ' --approve-paid-trial' : ''}\nif ($LASTEXITCODE -ne 0) { throw '${mode}_FAILED_NO_RETRY: inspect independent diagnostic evidence' }\n`
    await writeFile(path.join(directory, `${mode}_CAUSETRAIL_DIAGNOSTIC_V3.ps1`), script, { flag: 'wx' })
  }
  return manifest
}
export async function runObservedStreamingTrial(directory: string, outputsRoot: string, transport: typeof fetch, options: { observeProcessExit?: boolean } = {}) {
  const diagnostics = new ControlledRunDiagnostics({ outputsRoot, mode: 'OFFLINE_SSE_FIXTURE', noTools: true, ...options })
  try {
    const summary = await withRunDiagnostics(diagnostics.observer, () => runOfflineTrial(directory, transport))
    for (const role of summary.results) diagnostics.record({ stage: 'RESULT_ARCHIVE', phase: 'STAGE_OBSERVED', role: role.role, accountedRequests: role.physicalRequests }, summary)
    if (summary.status === 'FAILED') {
      for (const role of summary.results.filter(result => result.status !== 'PASS_STREAMING_COMPATIBILITY_ONLY')) {
        diagnostics.record({ stage: 'ENTRY', phase: 'STAGE_REJECTED', role: role.role, code: role.firstError ?? 'UNCLASSIFIED_FAILURE' }, summary)
      }
    }
    return { summary, diagnostic: diagnostics.finish(summary.status === 'PASS' ? 'SUCCEEDED' : 'FAILED', summary) }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException
    const archiveFailed = typeof failure.path === 'string' && path.resolve(failure.path).startsWith(path.resolve(directory) + path.sep)
      && ['EEXIST', 'EIO', 'ENOSPC', 'EACCES', 'EPERM'].includes(failure.code ?? '')
    diagnostics.record(archiveFailed ? { stage: 'RESULT_ARCHIVE', phase: 'RESULT_ARCHIVE_FAILED', code: 'RESULT_ARCHIVE_FAILED' }
      : { stage: 'ENTRY', phase: 'ENTRY_REJECTED', code: 'ENTRY_REJECTED' })
    diagnostics.finish('FAILED')
    throw error
  }
}
async function cli(args: string[]) {
  if (args.length === 3 && args[0] === '--prepare') { await prepareDiagnosticTrial(path.resolve(args[1]), path.resolve(args[2])); return }
  const [flag, mode, preparationFlag, directory, approval, faultName] = args
  const fault = mode === 'PRECHECK' && args.length === 6 && approval === '--fault' && diagnosticFaults.includes(faultName as DiagnosticFault) ? faultName as DiagnosticFault : undefined
  if (flag !== '--mode' || preparationFlag !== '--preparation' || !directory || !['PRECHECK', 'LIVE'].includes(mode)
    || (mode === 'PRECHECK' ? args.length !== 4 && !fault : args.length !== 5 || approval !== '--approve-paid-trial')) throw new Error('EXPLICIT_MODE_AND_APPROVAL_REQUIRED')
  const preparation = path.resolve(directory)
  const { metadata, manifest } = await verifyDiagnosticPreparation(preparation)
  if (metadata.kind !== 'STREAMING') throw new Error('STREAMING_PREPARATION_REQUIRED')
  if (mode === 'PRECHECK') {
    const fixture = fault ? await diagnosticStreamingFixture(fault) : await localFixture()
    try {
      const result = await runObservedStreamingTrial(path.join(preparation, `precheck-${randomUUID()}`), metadata.outputsRoot, fixture.transport)
      if (result.summary.status !== 'PASS') process.exitCode = 1
      else if (!fault) await writeFile(path.join(preparation, `precheck-pass-${randomUUID()}.json`), JSON.stringify({ status: 'PASS', manifestSha256: sha(JSON.stringify(manifest)) }), { flag: 'wx' })
      console.log(JSON.stringify({ status: result.summary.status, diagnostic: result.diagnostic, newRealModelRequests: 0 }))
    } finally { await fixture.close() }
    return
  }
  const config = path.join(preparation, `diagnostic-entry-${randomUUID()}.json`)
  await writeFile(config, JSON.stringify({ preparation, outputsRoot: metadata.outputsRoot, taskId: manifest.taskId, runId: manifest.runId }), { flag: 'wx' })
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', new URL('./diagnostic-entry-bootstrap.ts', import.meta.url).href,
    path.join(root, 'scripts/prepare-real-streaming-trial.ts'), '--mode', 'LIVE', '--preparation', preparation, '--approve-paid-trial'], {
    cwd: root, stdio: 'inherit', env: { ...process.env, CAUSETRAIL_DIAGNOSTIC_ENTRY_CONFIG: config } })
  const code = await new Promise<number>((resolve, reject) => { child.once('error', reject); child.once('exit', status => resolve(status ?? 1)) })
  process.exitCode = code
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await cli(process.argv.slice(2)).catch(() => { console.error('DIAGNOSTIC_V3_ENTRY_REJECTED_NO_RETRY'); process.exitCode = 1 })
}
