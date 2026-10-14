import { randomUUID } from 'node:crypto'
import { runStagedReadonlyE2E } from '../src/multi-agent/staged-readonly-e2e-runner.js'

const stage = process.argv[2]
if (!['LIVE-A', 'LIVE-B', 'LIVE-C'].includes(stage) || process.argv.length !== 3) {
  console.log(JSON.stringify({ status: 'BLOCKED', code: 'EXPLICIT_STAGE_REQUIRED_NO_NETWORK_FLAGS_SUPPORTED', network: 'NETWORK_DISABLED' }))
  process.exitCode = 2
} else {
  // No transport capability exists in this CLI. Future live authorization needs separate implementation.
  const result = await runStagedReadonlyE2E({ stage: stage as 'LIVE-A' | 'LIVE-B' | 'LIVE-C',
    taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}`, filename: '', expectedDigest: '' })
  console.log(JSON.stringify(result))
  process.exitCode = 2
}
