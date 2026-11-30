import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, open } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openSync, closeSync } from 'node:fs'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectTrialConfiguration, createTrialProviders, createTrialPlanning, generateTrialCandidate,
  createTrialCandidateReview, TRIAL_LIMITS, TRIAL_MODELS, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { TTL_STARTER, TTL_REQUIREMENTS, createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { inspectProviderReadiness, inspectFrozenTrial, assertTrialLiveLaunch,
  TRIAL_PROVIDER_TEMPLATE } from '../src/multi-agent/real-model-provider-readiness.js'
import { CONFIRMED_TRIAL_PROVIDERS, confirmedTrialEnvironment } from '../src/multi-agent/trial-provider-endpoints.js'
import { runSameProcessLiveTrial } from '../src/multi-agent/same-process-trial-launcher.js'
import { createTrialTerminalInteraction } from '../src/multi-agent/trial-terminal-interaction.js'
import { createTrialFailureEvidence } from '../src/multi-agent/trial-failure-telemetry.js'
import { parseTrialNetwork } from '../src/multi-agent/trial-network-route.js'

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const args = process.argv.slice(2), mode = args[0]
const root = path.resolve(args[1] ?? '')
if (!args[1] || !path.isAbsolute(args[1]) || !['prepare', 'preflight', 'generate', 'live'].includes(mode)) throw new Error('USAGE: prepare|preflight|generate|live ABSOLUTE_EVIDENCE_ROOT [APPROVAL_JSON]')
const save = (file: string, value: unknown) => writeFile(path.join(root, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const load = async <Value>(file: string): Promise<Value> => JSON.parse(await readFile(path.join(root, file), 'utf8')) as Value
const once = async (name: string) => { const file = await open(path.join(root, name), 'wx'); await file.close() }
let failureEvidence: ReturnType<typeof createTrialFailureEvidence> | undefined

async function main() {
  if (mode === 'live') {
    await inspectFrozenTrial(root)
    await once('LIVE_TERMINAL_SESSION_CLAIM')
    failureEvidence = createTrialFailureEvidence(root, await load('freeze.json'))
    const interaction = createTrialTerminalInteraction(root)
    const authorization = await interaction.confirmFees()
    await save('api-terminal-consent.json', { accepted: true, at: new Date().toISOString(),
      task: await inspectFrozenTrial(root), configuration: CONFIRMED_TRIAL_PROVIDERS, limits: TRIAL_LIMITS,
      exactInputTokenBound: 'UNVERIFIED', verifiedMonetaryCap: 'NO', authorizationCapabilitySerialized: false })
    const result = await runSameProcessLiveTrial({ root, authorization,
      observe: event => failureEvidence!.observe(event),
      nodeOptions: `--import=${pathToFileURL(path.join(sourceRoot, 'test/coding-v2-network-guard.mjs')).href}`,
      reviewCandidate: interaction.reviewCandidate, checkpointDecision: interaction.checkpointDecision })
    await save('same-process-result.json', result)
    failureEvidence.finish(result.status)
    console.log(result.status)
    if (result.status !== 'TASK_COMPLETED') process.exitCode = 1
    return
  }
  if (mode === 'preflight') {
    console.log(JSON.stringify({ configuration: CONFIRMED_TRIAL_PROVIDERS,
      readiness: inspectProviderReadiness(confirmedTrialEnvironment()), frozenTask: await inspectFrozenTrial(root),
      liveEntry: 'DISABLED_NO_REQUESTS_AUTHORIZED' }, null, 2))
    return
  }
  if (mode === 'prepare') {
    const network = parseTrialNetwork(process.env.MINICODE_TRIAL_PROXY_URL
      ? { mode: 'HTTP_CONNECT', proxyUrl: process.env.MINICODE_TRIAL_PROXY_URL } : { mode: 'DIRECT' })
    await mkdir(root, { recursive: true })
    await once('PREPARATION_CLAIM')
    const workspace = path.join(root, 'workspace')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    const runner = createTTLRunner(pathToFileURL(path.join(sourceRoot, 'node_modules/typescript/lib/typescript.js')).href)
    await writeFile(path.join(workspace, 'src/ttl-cache.ts'), TTL_STARTER, { flag: 'wx' })
    await writeFile(path.join(workspace, 'check.mjs'), runner, { flag: 'wx' })
    const id = randomUUID()
    const task: TrialTask = { taskId: `ttl-${id}`, runId: `run-${id}`, objective: 'Implement a generic, deterministic TTLCache with injectable clock',
      requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER, sourcePath: path.join(workspace, 'src/ttl-cache.ts'),
      runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: hash(runner), network, modelTimeoutMs: TRIAL_LIMITS.timeoutMs }
    await save('task.json', task)
    await save('freeze.json', { taskDigest: sha256Canonical(task), sourceSha256: hash(TTL_STARTER), runnerSha256: hash(runner),
      models: TRIAL_MODELS, limits: TRIAL_LIMITS, frozenAt: new Date().toISOString(), referenceImplementationProvided: false })
    await save('provider-template.json', TRIAL_PROVIDER_TEMPLATE)
    await save('provider-configuration.json', CONFIRMED_TRIAL_PROVIDERS)
    await save('provider-readiness.json', inspectProviderReadiness(confirmedTrialEnvironment()))
    const inspection = inspectTrialConfiguration(confirmedTrialEnvironment())
    await save('configuration-status.json', { ready: inspection.ready, errors: inspection.errors,
      credentialReferences: Object.values(inspection.configuration).map(value => value.credentialRef),
      endpoints: Object.fromEntries(Object.entries(inspection.configuration).map(([role, value]) => [role,
        { model: value.model, endpointConfigured: !!value.baseUrl }])) })
    console.log('PREPARED_NO_REAL_REQUESTS')
    return
  }
  const task = await load<TrialTask>('task.json')
  const freeze = await load<{ taskDigest: string; sourceSha256: string; runnerSha256: string }>('freeze.json')
  if (freeze.taskDigest !== sha256Canonical(task) || hash(await readFile(task.sourcePath)) !== freeze.sourceSha256
    || hash(await readFile(task.runnerPath)) !== freeze.runnerSha256) throw new Error('FROZEN_TASK_CHANGED')
  if (!args[2]) throw new Error('EXPLICIT_USER_APPROVAL_FILE_REQUIRED')
  const approval = JSON.parse(await readFile(path.resolve(args[2]), 'utf8'))
  if (mode === 'generate') {
    assertTrialLiveLaunch(inspectProviderReadiness(), approval)
    const inspected = inspectTrialConfiguration()
    if (!inspected.ready) throw new Error('PROVIDER_CONFIGURATION_BLOCKED')
    if (approval.kind !== 'REAL_MODEL_CODING_TRIAL_V1_USER_AUTHORIZATION' || approval.taskDigest !== freeze.taskDigest
      || approval.configurationDigest !== sha256Canonical(inspected.configuration)
      || sha256Canonical(approval.models) !== sha256Canonical(TRIAL_MODELS) || sha256Canonical(approval.limits) !== sha256Canonical(TRIAL_LIMITS)
      || approval.costAcceptance !== 'REQUEST_AND_TOKEN_LIMITS_ONLY_NO_PRICE_CAP' || !approval.confirmedBy?.trim()
      || !Number.isFinite(Date.parse(approval.expiresAt)) || Date.now() >= Date.parse(approval.expiresAt)) throw new Error('USER_AUTHORIZATION_REJECTED')
    await once('GENERATION_ONE_SHOT_CLAIM')
    const providers = createTrialProviders({ mode: 'EXPLICITLY_AUTHORIZED_LIVE', configuration: inspected.configuration,
      transports: { SUPERVISOR: globalThis.fetch, EXECUTOR: globalThis.fetch },
      readCredential: reference => process.env[reference.slice(4)], claimRequest: role => {
        if (Date.now() >= Date.parse(approval.expiresAt)) throw new Error('USER_AUTHORIZATION_EXPIRED')
        const descriptor = openSync(path.join(root, `${role}_REQUEST_CLAIM`), 'wx'); closeSync(descriptor)
      } })
    try {
      const planning = await createTrialPlanning(task, providers)
      const proposal = await planning.service.createPlan(planning.baseline)
      if (!proposal.ok) throw new Error('SUPERVISOR_PLAN_REJECTED')
      await save('plan.json', proposal)
      await save('planning-control.json', { baseline: planning.baseline, grant: planning.grant })
      const candidate = await generateTrialCandidate(task, proposal, providers)
      await mkdir(path.join(root, 'draft'))
      await writeFile(path.join(root, 'draft/ttl-cache.ts'), candidate.source, { flag: 'wx' })
      await save('candidate.json', candidate)
      const review = createTrialCandidateReview(task, proposal, candidate)
      await save('candidate-review-required.json', { reviewDigest: review.reviewDigest, candidateSha256: candidate.sha256,
        checklist: ['Audit source and diff without modifying candidate', 'Only TTLCache implementation; no imports, process/global access, filesystem, eval, network or child processes',
          'Review functional requirements and Plan; do not change frozen tests', 'Explicitly approve exact digest or stop'],
        next: 'WAIT_FOR_TRUSTED_HUMAN_CANDIDATE_APPROVAL_NO_SIGNATURE_ISSUED' })
      await save('supervisor-trace.json', planning.trace.read())
      await save('planning-ledger.json', await planning.budget.getLedgerSnapshot())
      console.log('CANDIDATE_ONLY_REQUIRES_HUMAN_APPROVAL_NO_CODING_AUTHORIZATION')
    } finally { await save('provider-accounting.json', providers.snapshot()); await providers.dispose() }
    return
  }
}

try { await main() } catch {
  if (mode === 'live') {
    try { failureEvidence?.finish('NOT_COMPLETED', 'CLI_EXCEPTION') }
    catch { console.error('TRIAL_EVIDENCE_PERSISTENCE_FAILED_NO_SUCCESS_RECORDED') }
  }
  console.error('TRIAL_STOPPED_FAIL_CLOSED_NO_AUTOMATIC_RETRY; inspect non-secret status and completed evidence; do not remove claim files')
  process.exitCode = 1
}
