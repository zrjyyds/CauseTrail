import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { runWindowsSupervisedTestOnlyJointController } from '../src/multi-agent/trial-joint-controller.js'
import { assertNativeValidatorScope, type NativeValidatorDeployment } from '../src/multi-agent/trial-native-validator.js'
import { jointValidatorFixtureTask, prepareJointValidatorTestOnlyFixture } from './joint-validator-test-only-fixture.js'

declare const JOINT_TEST_ROOT: string
declare const JOINT_TEST_RUN: string
declare const JOINT_TEST_TASK: string

async function main() {
  const [digest] = process.argv.slice(2)
  if (process.argv.length !== 3 || !/^[a-f0-9]{64}$/.test(digest ?? '') || !process.stdin.isTTY || !process.stdout.isTTY
    || process.platform !== 'win32' || process.execPath !== path.join(JOINT_TEST_ROOT, 'node/node.exe')
    || fileURLToPath(import.meta.url) !== path.join(JOINT_TEST_ROOT, 'controller/runtime/controller.mjs')) {
    throw new Error('JOINT_TEST_FIXED_INTERACTIVE_CONTROLLER_REQUIRED')
  }
  const deployment: NativeValidatorDeployment = JSON.parse(await readFile(path.join(JOINT_TEST_ROOT, 'deployment.json'), 'utf8'))
  assertNativeValidatorScope(deployment, digest)
  const directory = path.join(JOINT_TEST_ROOT, 'control', JOINT_TEST_RUN)
  const root = path.join(directory, 'input/session')
  if (deployment.root !== JOINT_TEST_ROOT || deployment.runId !== JOINT_TEST_RUN || deployment.taskId !== JOINT_TEST_TASK
    || deployment.taskDigest !== sha256Canonical(jointValidatorFixtureTask(root, JOINT_TEST_TASK, JOINT_TEST_RUN))
    || await realpath(os.tmpdir()) !== path.join(directory, 'input')) throw new Error('JOINT_TEST_FROZEN_SCOPE_REJECTED')
  for (const asset of deployment.assets) {
    const file = path.join(JOINT_TEST_ROOT, asset.file), stat = await lstat(file)
    if (!stat.isFile() || await realpath(file) !== file || stat.size !== asset.bytes
      || createHash('sha256').update(await readFile(file)).digest('hex') !== asset.sha256) throw new Error('JOINT_TEST_ASSET_REJECTED')
  }
  await writeFile(path.join(directory, 'controller-session-started.json'), JSON.stringify({ taskId: JOINT_TEST_TASK,
    runId: JOINT_TEST_RUN, digest, pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' })
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const events: unknown[] = []
  let fixture: Awaited<ReturnType<typeof prepareJointValidatorTestOnlyFixture>> | undefined
  try {
    if (await terminal.question('Authorize both fixed TEST_ONLY fixture checkpoints, subject to independent acceptance? Type APPROVE_TEST_ONLY_CHECKPOINTS: ')
      !== 'APPROVE_TEST_ONLY_CHECKPOINTS') throw new Error('JOINT_TEST_CHECKPOINT_PREAPPROVAL_REQUIRED')
    fixture = await prepareJointValidatorTestOnlyFixture({ root, taskId: JOINT_TEST_TASK, runId: JOINT_TEST_RUN,
    guard: path.join(JOINT_TEST_ROOT, 'controller/coding-v2-network-guard.mjs'), observe: event => events.push(event),
    reviewCandidate: async preview => ({ decision: await terminal.question(`OFFLINE_MOCK fixture ${preview.candidateSha256}. Type APPROVE: `) === 'APPROVE' ? 'APPROVE' : 'REJECT',
      reviewDigest: preview.reviewDigest, candidateSha256: preview.candidateSha256, confirmedBy: 'LOCAL_TEST_ONLY_HUMAN' }),
    checkpointDecision: phase => {
      process.stdout.write(`TEST_ONLY ${phase}: fixed fixture checkpoint permitted by separate authorization B; not LIVE completion.\n`)
      return 'APPROVE_CONTINUE'
    } })
    const result = await runWindowsSupervisedTestOnlyJointController({ trial: fixture.trial,
      validator: { deployment, deploymentDigest: digest } })
    await writeFile(path.join(directory, 'controller-result.json'), JSON.stringify({ result, events,
      candidateExecution: 'OFFLINE_MOCK_NO_WINDOWS_CANDIDATE', liveJointAcceptance: 'NOT_VERIFIED', realModelRequests: 0 }), { flag: 'wx' })
    process.stdout.write(result.status === 'TASK_COMPLETED' ? 'PASS_VALIDATOR_SUPERVISION_TEST_ONLY_NOT_LIVE\n' : 'NOT_COMPLETED_NO_RETRY\n')
    if (result.status !== 'TASK_COMPLETED') process.exitCode = 1
  } catch (error) {
    const message = error instanceof Error && /^[A-Z0-9_:.-]{1,250}$/.test(error.message) ? error.message : 'JOINT_TEST_FAILED_REDACTED'
    try { await writeFile(path.join(directory, 'controller-failure.json'), JSON.stringify({ message, events }), { flag: 'wx' }) } catch {}
    throw new Error(message)
  } finally { terminal.close(); await fixture?.trial.providers.dispose() }
}

await main()
