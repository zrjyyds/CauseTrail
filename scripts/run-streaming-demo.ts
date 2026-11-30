import { randomUUID, createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createTrialProviders, createTrialPlanning, generateTrialCandidate, readTrialCandidateProvenance, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { TTL_STARTER, TTL_REQUIREMENTS, createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { startOfflineResponsesFixture } from './streaming-offline-fixture.js'
import { LiveProgress, renderCliProgress } from '../src/web/live-progress.js'
import { HistoryStore } from '../src/web/history-store.js'
import { startWebConsole } from '../src/web/server.js'
import type { DisplayProgressEvent } from '../src/web/contracts.js'
import { DiagnosticCapture } from '../src/web/diagnostic-capture.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const port = Number(process.argv[2] ?? 4317)
if (!Number.isInteger(port) || port < 1024 || port > 65535 || process.argv.length > 3) throw new Error('Usage: npm run streaming:demo -- [4317]')
const output = path.resolve(root, '..', 'outputs', `minicode-offline-stream-${randomUUID()}`)
await mkdir(path.join(output, 'workspace', 'src'), { recursive: true })
const runner = createTTLRunner(pathToFileURL(path.join(root, 'node_modules/typescript/lib/typescript.js')).href)
const task: TrialTask = { taskId: `stream-${randomUUID()}`, runId: `run-${randomUUID()}`, objective: 'Offline streaming wiring demonstration',
  requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER, sourcePath: path.join(output, 'workspace', 'src', 'ttl-cache.ts'),
  runnerPath: path.join(output, 'workspace', 'check.mjs'), runnerSha256: createHash('sha256').update(runner).digest('hex'), responsesStreaming: true }
await writeFile(task.sourcePath, TTL_STARTER)
await writeFile(task.runnerPath, runner)
const fixture = await startOfflineResponsesFixture({ delayMs: 100 })
const progress = new LiveProgress()
const id = progress.register({ taskId: task.taskId, runId: task.runId, taskName: 'Streaming V1 / OFFLINE SSE', objective: task.objective,
  executionMode: 'OFFLINE_SSE_FIXTURE', status: 'NOT_VERIFIED', startedAt: new Date().toISOString(), endedAt: null, evidenceStatus: 'NOT_VERIFIED',
  models: Object.entries(CONFIRMED_TRIAL_PROVIDERS).map(([role, value]) => ({ role, model: value.model, provider: value.providerId })) })
const journal: DisplayProgressEvent[] = []
const capture = new DiagnosticCapture(path.resolve(root, '..', 'outputs'), task, { mode: 'OFFLINE_SSE_FIXTURE', toolsExecuted: 0, fileMutations: 0 })
let captureOutcome: 'SUCCEEDED' | 'FAILED' | 'NOT_VERIFIED' = 'NOT_VERIFIED'
const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, streaming: true,
  onDiagnosticObservation: capture.observe,
  transports: { SUPERVISOR: fixture.transport, EXECUTOR: fixture.transport }, readCredential: () => 'OFFLINE_ONLY_SENTINEL', claimRequest: () => {},
  onProgress: event => { const published = progress.publish(event); if (published) journal.push(published); renderCliProgress(event, text => process.stdout.write(text)) } })
const web = await startWebConsole({ store: new HistoryStore(path.resolve(root, '..', 'outputs'), 'C:\\MiniCodeValidatorE2ETest\\controller'),
  distRoot: path.join(root, 'web/dist'), port, progress })
console.log(`OFFLINE ONLY / no model requests\n${web.url}/#${id}\nEvidence: ${output}\nStop: Ctrl+C`)
let stopping = false
const run = (async () => {
  try {
    await new Promise(resolve => setTimeout(resolve, 2500))
    if (stopping) return
    const planning = await createTrialPlanning(task, providers)
    const proposal = await planning.service.createPlan(planning.baseline)
    if (!proposal.ok) throw new Error('OFFLINE_PLAN_REJECTED')
    const validation = (role: 'SUPERVISOR' | 'EXECUTOR', phase: 'plan_validated' | 'candidate_validated') => {
      const prior = progress.snapshot(id)?.events.slice().reverse().find(event => event.role === role)
      if (prior) { const event = { ...prior, phase, text: undefined }; const published = progress.publish(event); if (published) journal.push(published); renderCliProgress(event, text => process.stdout.write(text)) }
    }
    validation('SUPERVISOR', 'plan_validated')
    const candidate = await generateTrialCandidate(task, proposal, providers)
    const provenance = readTrialCandidateProvenance(providers, candidate, 'TEST_ONLY')
    validation('EXECUTOR', 'candidate_validated')
    await writeFile(path.join(output, 'result.json'), JSON.stringify({ status: 'WAITING_HUMAN_APPROVAL', executionMode: 'OFFLINE_SSE_FIXTURE',
      taskId: task.taskId, runId: task.runId, provenance, counts: fixture.counts, usage: providers.snapshot(), realModelRequests: 0 }, null, 2))
    console.log('Plan validated; Candidate provenance verified. WAITING_HUMAN_APPROVAL; no tools executed.')
    captureOutcome = 'SUCCEEDED'
  } catch {
    captureOutcome = 'FAILED'
    console.error('OFFLINE_STREAM_DEMO_FAILED; no trusted completion issued')
    process.exitCode = 1
  } finally {
    if (!capture.finish(captureOutcome).persisted) process.exitCode = 1
    await writeFile(path.join(output, 'display-events.json'), JSON.stringify(journal, null, 2))
    await providers.dispose(); await fixture.close()
  }
})()
const stop = () => { if (!stopping) { stopping = true; void (async () => { await providers.dispose(); await fixture.close(); await run; await web.close() })() } }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
