import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeFileSync } from 'node:fs'

function windowsToWsl(filename) {
  const match = /^[A-Za-z]:\\/.exec(filename)
  if (!match) throw new Error('USER_GUARDIAN_WSL_PATH_REJECTED')
  return '/mnt/' + filename[0].toLowerCase() + '/' + filename.slice(3).replaceAll('\\', '/')
}

/** Invoked by run-input-guardian after it verifies all grants and consumes Docker once. */
export async function captureGrantedRun(permit, launchArgs) {
  const { binding, ownerSid, installationRoot, nodeSha256 } = permit
  if (binding.guardian.path !== fileURLToPath(import.meta.url)) throw new Error('USER_GUARDIAN_MODULE_PATH_REJECTED')
  permit.assertCurrent()
  const { observer } = binding
  const [{ startIndependentSession }, { captureObservedProcess }, { verifyCrossDomainEvidence }] = await Promise.all([
    import(pathToFileURL(observer.sessionModule.path).href),
    import(pathToFileURL(observer.captureModule.path).href),
    import(pathToFileURL(observer.verifierModule.path).href),
  ])
  permit.assertCurrent()
  const session = startIndependentSession({ configPath: binding.sessionConfig.path, configSha256: binding.sessionConfig.sha256,
    configLinuxPath: windowsToWsl(binding.sessionConfig.path), directory: binding.sessionDirectory })
  let windows, linux, independent, firstError
  try {
    await session.ready
    session.signal.throwIfAborted()
    permit.markReady()
    windows = await captureObservedProcess({
      observerPath: observer.windowsBinary.path, observerSha256: observer.windowsBinary.sha256,
      executable: path.join(installationRoot, 'node.exe'), executableSha256: nodeSha256,
      args: [path.join(installationRoot, 'controller.mjs'), ...launchArgs],
      directory: observer.windowsDirectory, workingDirectory: observer.workingDirectory,
      expectedSid: ownerSid, expectedSessionId: 1, timeoutMs: 3600000,
      signal: session.signal, env: { ...process.env, ...session.supervisionEnv },
      guardianLeasePath: session.leasePath, guardianLeaseMaxAgeMs: session.config.leaseMs,
    })
  } catch (error) {
    firstError = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'USER_GUARDIAN_EXCEPTION'
  } finally {
    // The consumed Docker grant includes cleanup of this session's resources.
    // Cleanup remains necessary when the authorization or lease expires.
    linux = await session.stop()
  }
  if (!firstError && linux.status === 'PASS_TEST_ONLY') {
    try { independent = verifyCrossDomainEvidence(session.config) }
    catch { firstError = 'USER_CROSS_DOMAIN_INDEPENDENT_READBACK_FAILED' }
  }
  const observedCode = windows?.observationComplete === true ? windows.rootOsExitCode : undefined
  const known = Number.isSafeInteger(observedCode) && observedCode >= 0 && observedCode <= 0xffffffff
  const complete = known && observedCode === 0 && !firstError && linux.status === 'PASS_TEST_ONLY' && independent
  const osExitCode = known && observedCode !== 0 ? observedCode : complete ? 0 : 1
  const result = { status: complete ? 'EXECUTION_PENDING_INDEPENDENT_E2E_ACCEPTANCE' : 'BLOCKED', osExitCode,
    jointE2e: 'NOT_VERIFIED', firstError: firstError ?? null, windows, linux, independent, automaticRetries: 0 }
  writeFileSync(path.join(binding.sessionDirectory, 'CROSS_DOMAIN_RESULT.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  return result
}
