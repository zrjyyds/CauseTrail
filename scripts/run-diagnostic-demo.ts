import { randomUUID, createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createTrialProviders, createTrialPlanning, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { TTL_STARTER, TTL_REQUIREMENTS, createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { DiagnosticCapture } from '../src/web/diagnostic-capture.js'
import { renderCliProgress } from '../src/web/live-progress.js'
import { startOfflineResponsesFixture } from './streaming-offline-fixture.js'

export async function runDiagnosticDemo(outputsRoot: string, mode: 'output' | 'disconnect' | 'normal' = 'output') {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const runner = createTTLRunner(pathToFileURL(path.join(root, 'node_modules/typescript/lib/typescript.js')).href)
  const task: TrialTask = { taskId: `diag-task-${randomUUID()}`, runId: `diag-run-${randomUUID()}`,
    objective: 'Diagnostic V2 controlled offline SSE operation', requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER,
    sourcePath: path.join(root, 'unused-offline-source.ts'), runnerPath: path.join(root, 'unused-offline-check.mjs'),
    runnerSha256: createHash('sha256').update(runner).digest('hex'), responsesStreaming: true }
  const capture = new DiagnosticCapture(outputsRoot, task, { mode: 'OFFLINE_SSE_FIXTURE', toolsExecuted: 0, fileMutations: 0 })
  const fixture = await startOfflineResponsesFixture({ disconnectAfterDeltas: mode === 'disconnect' ? 2 : undefined,
    mutate: final => { if (mode === 'output') final.output = [] } })
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, streaming: true,
    transports: { SUPERVISOR: fixture.transport, EXECUTOR: fixture.transport }, readCredential: () => 'OFFLINE_ONLY_SENTINEL', claimRequest: () => {},
    onDiagnosticObservation: capture.observe, onProgress: event => renderCliProgress(event, text => process.stdout.write(text)) })
  let outcome: 'FAILED' | 'SUCCEEDED' = 'FAILED'
  let persisted = false
  try {
    const planning = await createTrialPlanning(task, providers)
    const proposal = await planning.service.createPlan(planning.baseline)
    if (proposal.ok) outcome = 'SUCCEEDED'
  } finally {
    const result = capture.finish(outcome)
    persisted = result.persisted
    try { await providers.dispose() } finally { await fixture.close() }
    console.log(JSON.stringify({ directory: capture.directory, taskId: task.taskId, runId: task.runId, outcome,
      persisted: result.persisted, localHttpRequests: fixture.counts, newRealModelRequests: 0, toolsExecuted: 0 }))
  }
  if (!persisted) throw new Error('DIAGNOSTIC_PERSISTENCE_FAILED')
  return { capture, outcome, counts: fixture.counts }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[3] ?? 'output'
  if (process.argv.length > 4 || !['output', 'disconnect', 'normal'].includes(mode)) throw new Error('Usage: npm run diagnostic:demo -- [existing-output-root] [output|disconnect|normal]')
  const result = await runDiagnosticDemo(path.resolve(process.argv[2] ?? fileURLToPath(new URL('../../outputs', import.meta.url))), mode as 'output' | 'disconnect' | 'normal')
  if (result.outcome === 'FAILED') process.exitCode = 1
}
