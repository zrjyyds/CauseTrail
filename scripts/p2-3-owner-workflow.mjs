export async function runOwnerWorkflow({ invoke, readSignedDigest, record, readOutcome, preauthorized = false, reuseVersion = false, diagnosis = false }) {
  let stage = 'verify-requests'
  const run = async (next, digest) => {
    stage = next
    record({ stage, state: 'STARTED' })
    await invoke(stage, digest)
    record({ stage, state: 'COMPLETED' })
  }
  try {
    await run('verify-requests')
    await run('verify-prerequisites')
    if (!preauthorized) await run('sign')
    stage = 'verify-signed'
    const signed = readSignedDigest()
    if (!/^[a-f0-9]{64}$/.test(signed ?? '')) throw new Error('P2_WORKFLOW_SIGNED_DIGEST_REQUIRED')
    record({ stage, state: 'COMPLETED', signedSetSha256: signed })
    if (!reuseVersion) await run('install', signed)
    if (diagnosis) await run('experiment-diagnosis', signed)
    await run('execute', signed)
    await run('readback', signed)
    const readback = readOutcome(true)
    record({ stage: 'terminal', state: 'PASS', readback, automaticRetries: 0 })
    return readback
  } catch (error) {
    const readback = readOutcome(false)
    const stageError = /^[A-Z][A-Z0-9_]{1,180}$/.test(error?.message ?? '') ? error.message : 'P2_WORKFLOW_FAILED'
    record({ stage: 'terminal', failedStage: stage, state: 'BLOCKED', firstError: readback?.firstError ?? stageError,
      readback, automaticRetries: 0 })
    throw error
  }
}
