import './coding-v2-network-guard.mjs'
import { createPublicKey } from 'node:crypto'
import { createOfflineCodingV2Host } from '../src/multi-agent/trusted-executor-host.ts'
let input = ''
for await (const chunk of process.stdin) input += chunk
const data = JSON.parse(input)
const host = await createOfflineCodingV2Host({ ...data.options,
  reviewerPublicKey: createPublicKey(data.publicKey) })
try {
  host.authorize(data.token)
  process.exitCode = 2
} catch {
  console.log('CODING_V2_RESTART_REPLAY_DENIED')
} finally { host.close() }
