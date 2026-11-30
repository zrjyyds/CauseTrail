import { inspectDockerJointDelegatedTaskBundle, type DockerJointTaskBundle } from '../src/multi-agent/docker-joint-delegated-issuer.js'
import { inspectDockerJointAdmissionSelfTestBundle, type DockerJointAdmissionSelfTestBundle } from '../src/multi-agent/docker-joint-admission-self-test.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

// A fixed data-only subprocess. It never loads a key, grants authority or runs a task.
try {
  let raw = ''
  for await (const chunk of process.stdin) {
    raw += chunk.toString('utf8')
    if (Buffer.byteLength(raw) > 1048576) throw new Error('V2_PUBLIC_INPUT_LIMIT')
  }
  const value = JSON.parse(raw)
  if (process.argv.length !== 3 || !['SIGN_CODING', 'SIGN_SELF_TEST'].includes(process.argv[2]!)) throw new Error('V2_PUBLIC_MODE')
  if (process.argv[2] === 'SIGN_CODING') inspectDockerJointDelegatedTaskBundle(value as DockerJointTaskBundle)
  else inspectDockerJointAdmissionSelfTestBundle(value as DockerJointAdmissionSelfTestBundle)
  process.stdout.write(JSON.stringify({ status: 'CONTENT_ONLY_NOT_AUTHORITY', payloadDigest: sha256Canonical(value.taskGrant) }))
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'V2_PUBLIC_VALIDATION_FAILED') + '\n')
  process.exitCode = 1
}
