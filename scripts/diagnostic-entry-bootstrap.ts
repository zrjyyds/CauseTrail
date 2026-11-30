import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ControlledRunDiagnostics } from '../src/web/controlled-run-diagnostics.js'
import { installEntryDiagnostics } from '../src/runtime/provider/diagnostic-observation.js'
import { verifyDiagnosticPreparation } from '../src/web/diagnostic-entry-preparation.js'

const filename = process.env.CAUSETRAIL_DIAGNOSTIC_ENTRY_CONFIG
if (!filename || !path.isAbsolute(filename)) throw new Error('DIAGNOSTIC_ENTRY_CONFIG_REQUIRED')
const config = JSON.parse(readFileSync(filename, 'utf8'))
const { manifest, metadata } = await verifyDiagnosticPreparation(config.preparation)
const coding = metadata.kind === 'CODING'
const expectedEntry = fileURLToPath(new URL(`../${metadata.sourceEntry}`, import.meta.url))
if (config.taskId !== manifest.taskId || config.runId !== manifest.runId || config.outputsRoot !== metadata.outputsRoot
  || path.resolve(process.argv[1]) !== expectedEntry
  || (coding ? process.argv[2] !== 'live' || process.argv[3] !== config.preparation
    : !process.argv.includes('--approve-paid-trial') || process.argv[process.argv.indexOf('--preparation') + 1] !== config.preparation
      || process.argv[process.argv.indexOf('--mode') + 1] !== 'LIVE')) throw new Error('DIAGNOSTIC_ENTRY_BINDING_REJECTED')
process.once('exit', code => {
  let outcome: 'SUCCEEDED' | 'FAILED' | 'NOT_VERIFIED' = 'NOT_VERIFIED'
  try {
    const raw = readFileSync(coding ? path.join(config.preparation, 'same-process-result.json') : path.join(config.preparation, `live-${manifest.runId}`, 'summary.json'))
    if (raw.length > 2 * 1024 * 1024) throw new Error('SUMMARY_LIMIT')
    const summary = JSON.parse(raw.toString('utf8'))
    if (coding || summary.taskId === manifest.taskId && summary.runId === manifest.runId) outcome = summary.status === (coding ? 'TASK_COMPLETED' : 'PASS') && code === 0 ? 'SUCCEEDED' : 'FAILED'
  } catch {}
  if (code !== 0) { diagnostics.record({ stage: 'PROCESS', phase: 'ENTRY_EXIT_NONZERO', code: 'ENTRY_EXIT_NONZERO' }); outcome = 'FAILED' }
  diagnostics.finish(outcome)
})
const diagnostics = new ControlledRunDiagnostics({ outputsRoot: config.outputsRoot, mode: 'LIVE_TEST_ONLY', identity: manifest, noTools: !coding,
  runKind: coding ? 'CODING_TRIAL' : 'STREAMING_COMPATIBILITY' })
installEntryDiagnostics(diagnostics.observer)
