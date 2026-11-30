import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTrialProviders, TRIAL_MODELS, TRIAL_LIMITS, type TrialRole, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import type { TrialHumanPreview } from '../src/multi-agent/same-process-trial-launcher.js'
import type { TrialControlEvent } from '../src/multi-agent/trial-coding-application-session.js'
import { offlineCandidateExecution } from '../test/trusted-candidate-execution-fixture.js'

export const fixtureCandidate = 'export function add(first, second) { return first + second }\n'
const initialSource = 'export function add(first, second) { return 0 }\n'
const runner = 'import assert from "node:assert/strict"; import {add} from "./src/add.mjs"; assert.equal(add(2, 3), 5);\n'

export function jointValidatorFixtureTask(root: string, taskId: string, runId: string): TrialTask {
  return { taskId, runId, objective: 'TEST_ONLY independent Validator supervision over an explicit OFFLINE_MOCK coding fixture',
    requirements: ['Export add(first, second) returning their sum; no imports or side effects.'], initialSource,
    sourcePath: path.join(root, 'workspace/src/add.mjs'), runnerPath: path.join(root, 'workspace/check.mjs'),
    runnerSha256: codingSha256(runner) }
}

export async function prepareJointValidatorTestOnlyFixture(options: Readonly<{
  root: string; taskId: string; runId: string; guard: string
  reviewCandidate: (preview: TrialHumanPreview) => Promise<unknown>
  checkpointDecision: (phase: 'STEP_LOCAL' | 'TASK_FINAL') => 'APPROVE_CONTINUE' | 'ESCALATE'
  observe: (event: TrialControlEvent) => void
}>) {
  const task = jointValidatorFixtureTask(options.root, options.taskId, options.runId)
  await mkdir(path.join(options.root, 'workspace/src'), { recursive: true })
  for (const [file, content] of [[task.sourcePath, initialSource], [task.runnerPath, runner],
    [path.join(options.root, 'task.json'), JSON.stringify(task)],
    [path.join(options.root, 'freeze.json'), JSON.stringify({ taskDigest: sha256Canonical(task),
      sourceSha256: codingSha256(initialSource), runnerSha256: task.runnerSha256 })]]) {
    await writeFile(file, content, { flag: 'wx' })
  }
  const sends: TrialRole[] = []
  const transport = (role: TrialRole): typeof fetch => async (_target, init) => {
    sends.push(role)
    const body = JSON.parse(String(init?.body))
    const contract = role === 'SUPERVISOR' ? JSON.parse(body.input.find((item: { role: string }) => item.role === 'user').content) : undefined
    const plan = contract ? { schemaVersion: '1.0', planId: `${task.runId}-fixture-plan`, objective: contract.task.objective,
      assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
      createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(stepId => ({ id: stepId, title: `Fixture ${stepId}`,
        description: 'TEST_ONLY fixed fixture', dependsOn: stepId === 'A' ? [] : ['A'], allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: [], expectedOutputs: [], maxAttempts: 1, optional: false,
        successCriteria: [{ id: `criterion-${stepId}`, type: 'custom_evaluator', target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) } : undefined
    const answer = role === 'EXECUTOR' ? { source: fixtureCandidate } : { binding: contract.binding, plan,
      stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }
    return new Response(JSON.stringify({ id: `${role}-TEST_ONLY-fixture`, model: TRIAL_MODELS[role], status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
      usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
    readCredential: () => 'TEST_ONLY-fixture-not-a-credential', claimRequest: () => undefined })
  const execution = offlineCandidateExecution(path.join(options.root, 'workspace'))
  return { task, sends, execution, trial: { root: options.root, providers,
    authorization: { kind: 'TEST_ONLY_TRIAL_AUTHORIZATION', taskDigest: sha256Canonical(task),
      configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS), models: TRIAL_MODELS, limits: TRIAL_LIMITS,
      riskAcceptance: 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST', confirmedBy: 'TEST_ONLY-local-controller',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
    candidateExecution: { mode: 'TEST_ONLY_ISOLATED' as const, adapter: execution.adapter },
    nodeOptions: `--import=${pathToFileURL(options.guard).href}`, reviewCandidate: options.reviewCandidate,
    checkpointDecision: options.checkpointDecision, observe: options.observe } }
}
