import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { it } from 'node:test'
import { executeFixedDockerPreparationStep, inspectFixedDockerPreparationPackage,
  inspectTransportSessionEnvelope,
  type FixedDockerPreparationPackage } from '../scripts/causetrail-e2e/Invoke-DockerBackendPreparation.js'

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const sid = 'S-1-5-21-4275230604-61085315-700931950-1001'
const sourcePaths = ['scripts/causetrail-e2e/pre-node-no-tty-sudo-preflight.py', 'scripts/extract-windows-linux-docker-node.py',
  'scripts/causetrail-e2e/ReadOnly-Worker-Preflight.ts', 'scripts/run-windows-linux-docker-smoke.ts',
  'scripts/causetrail-e2e/Invoke-DockerBackendPreparation.ts']
const fixture = () => {
  const output = path.resolve('../outputs/causetrail-wsl-transport-closure-20261106')
  const root = realpathSync(mkdtempSync(path.join(output, 'fixed-preparation-offline-')))
  const pin = (relative: string) => {
    const target = path.join(root, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, 'SYNTHETIC_PIN_' + relative, { flag: 'wx' })
    return { path: target, sha256: sha(readFileSync(target)) }
  }
  const files = sourcePaths.map(relative => ({ ...pin(relative), path: relative }))
  const pkg: FixedDockerPreparationPackage = { protocol: 'causetrail-fixed-docker-backend-package-v1', scope: 'TEST_ONLY',
    sourceRoot: root, runMarker: '1234567890abcdef12345678', windowsNode: pin('node.exe'), windowsEntrypoint: pin('entry.mjs'),
    readonlyWorkerBundle: pin('readonly.mjs'), helloBundle: pin('hello.mjs'), workerBundle: pin('worker.mjs'), files }
  const options = { package: pkg, packageSha256: sha(JSON.stringify(pkg)), sourceRoot: root, evidenceRoot: path.join(root, 'evidence') }
  return { pkg, root, options }
}
const transportReport = () => ({ protocol: 'causetrail-no-node-wsl-transport-v1', status: 'PASS_NO_NODE_WSL_TRANSPORT',
  physicalTransport: 'WSL_REAL_PRE_NODE_PYTHON', windowsSid: sid, commandCount: 0, containersCreated: 0,
  nodeRuntimeUsed: false, workerVerified: false, formalAcceptance: 'NOT_VERIFIED', liveEnabled: false,
  identity: { uid: 1000, gid: 1000, user: 'zrj', stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false,
    controllingTTY: false, stdinFdType: 'PIPE', pid: 201, ppid: 200, sessionId: 201, processGroupId: 201 },
  authenticationPrompts: 0, dockerCommandsExecuted: 0 })
const captured = (value: unknown, stderr = '', status = 0) => ({ status, stdout: Buffer.from(JSON.stringify(value)), stderr: Buffer.from(stderr) })
const session = (argv: string[], probe = transportReport()) => {
  const nonce = argv[argv.indexOf('--launch-nonce') + 1]!, scriptSha256 = argv[argv.indexOf('--expected-sha256') + 1]!
  const childArgv = ['/usr/bin/python3', '-I', '-B', ...argv.slice(13).filter(item => item !== '--session-bootstrap')]
  const stdout = Buffer.from(JSON.stringify({ ...probe, launchNonce: nonce, scriptSha256, isolatedPython: 1, dontWriteBytecode: true }))
  return { protocol: 'causetrail-wsl-transport-session-v1', scope: 'TRANSPORT_ONLY', status: 'PASS_SESSION_TRANSPORT',
    launchNonce: nonce, scriptSha256, windowsSid: sid, parentIdentity: { pid: 200, uid: 1000, gid: 1000, user: 'zrj' },
    child: { argv: childArgv, pid: 201, exitCode: 0, signal: null, timedOut: false, reaped: true, cleanupConfirmed: true,
      stdoutBase64: stdout.toString('base64'), stdoutBytes: stdout.length, stdoutSha256: sha(stdout),
      stderrBase64: '', stderrBytes: 0, stderrSha256: sha('') }, dockerCommandsExecuted: 0,
    formalAcceptance: 'NOT_VERIFIED', liveEnabled: false }
}
const transportCapture = (_file: string, argv: string[]) => captured(session(argv))

it('transport alone uses fixed no-TTY WSL Python argv and never reaches Docker, export or Worker', () => {
  const { options } = fixture(), calls: { file: string; argv: string[] }[] = []
  const result = executeFixedDockerPreparationStep({ ...options, step: 'transport' }, (file, argv) => {
    calls.push({ file, argv }); return transportCapture(file, argv)
  })
  assert.equal(result.status, 'PASS')
  assert.equal(result.scope, 'TEST_ONLY')
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.file, 'C:\\Windows\\System32\\wsl.exe')
  assert.deepEqual(calls[0]!.argv.slice(0, 14), ['--distribution', 'Ubuntu', '--user', 'zrj', '--exec', '/usr/bin/env', '-i',
    'PATH=/usr/bin:/bin', 'LANG=C.UTF-8', 'HOME=/tmp', '/usr/bin/python3', '-I', '-B',
    '/mnt/' + options.sourceRoot[0]!.toLowerCase() + '/' + options.sourceRoot.slice(3).replaceAll('\\', '/') + '/' + sourcePaths[0]])
  assert.deepEqual(calls[0]!.argv.slice(-5, -3), ['--docker-access', 'TRANSPORT_ONLY'])
  assert.equal(calls[0]!.argv.at(-3), '--session-bootstrap')
  assert.match(calls[0]!.argv.at(-1)!, /^[a-f0-9]{32}$/)
  assert.ok(!calls[0]!.argv.includes('--tty'))
  assert.ok(!calls[0]!.argv.includes('--execute-authorized-test-only'))
})

it('any launcher stderr including late warning after a success receipt stops the chain', () => {
  for (const raw of ['SYNTHETIC_WSL_WARNING\n', 'SYNTHETIC_LATE_STDERR\n']) {
    const { options } = fixture()
    const result = executeFixedDockerPreparationStep({ ...options, step: 'transport' }, (_file, argv) => captured(session(argv), raw))
    assert.equal(result.status, 'STOP')
    assert.equal(result.firstUnderlyingError, 'UNTRUSTED_TRANSPORT_OR_CHILD_STDERR_SEE_RAW')
    assert.equal(readFileSync(path.join(options.evidenceRoot, 'transport-python.stderr.raw'), 'utf8'), raw)
    let called = false
    assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => {
      called = true; return captured({})
    }), /PREPARATION_PREVIOUS_STEP_REJECTED/)
    assert.equal(called, false)
  }
})

it('inventory missing-group or permission first error is preserved and export cannot execute', () => {
  for (const error of ['LINUX_DOCKER_GROUP_REQUIRED', 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock']) {
    const { options } = fixture()
    executeFixedDockerPreparationStep({ ...options, step: 'transport' }, transportCapture)
    const result = executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => captured({
      ...transportReport(), protocol: 'causetrail-user-socket-inventory-v1', status: 'STOP_PRE_NODE_PREFLIGHT',
      firstUnderlyingError: error, exitCode: 1, commandCount: error.startsWith('permission') ? 1 : 0 }, '', 1))
    assert.equal(result.status, 'STOP')
    assert.equal(result.firstUnderlyingError, error)
    assert.equal(result.failedProbe.exitCode, 1)
    let invoked = false
    assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'export-node' }, () => {
      invoked = true; return captured({})
    }), /PREPARATION_PREVIOUS_STEP_REJECTED/)
    assert.equal(invoked, false)
  }
})

it('unknown child error is retained only as raw bytes, not copied into the safe summary', () => {
  const { options } = fixture()
  const result = executeFixedDockerPreparationStep({ ...options, step: 'transport' }, () => captured({
    ...transportReport(), status: 'STOP_PRE_NODE_PREFLIGHT', firstUnderlyingError: 'SYNTHETIC_PRIVATE_DETAIL' }, '', 1))
  assert.equal(result.status, 'STOP')
  assert.equal(result.firstUnderlyingError, 'PREPARATION_CHILD_FAILED_SEE_RAW')
  assert.match(readFileSync(path.join(options.evidenceRoot, 'transport-python.stdout.raw'), 'utf8'), /SYNTHETIC_PRIVATE_DETAIL/)
})

it('source-root, pin or package marker drift is rejected before invoking a child', () => {
  const { options, pkg, root } = fixture()
  for (const changed of [{ ...pkg, sourceRoot: path.dirname(root) }, { ...pkg, runMarker: pkg.runMarker + '\n' },
    { ...pkg, workerBundle: { ...pkg.workerBundle, sha256: '0'.repeat(64) } }]) {
    assert.throws(() => inspectFixedDockerPreparationPackage(changed, root), /PREPARATION_(PACKAGE_REJECTED|PIN_MISMATCH)/)
  }
  assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => captured({})))
})

it('previous raw mutation, package mismatch and marker mismatch stop later steps before any child', () => {
  for (const mutation of ['raw', 'package', 'marker']) {
    const { options, pkg } = fixture()
    executeFixedDockerPreparationStep({ ...options, step: 'transport' }, transportCapture)
    let next = options
    if (mutation === 'raw') writeFileSync(path.join(options.evidenceRoot, 'transport-python.stdout.raw'), 'changed')
    if (mutation === 'package') next = { ...options, packageSha256: '0'.repeat(64) }
    if (mutation === 'marker') next = { ...options, package: { ...pkg, runMarker: 'abcdef0123456789abcdef01' } }
    let called = false
    assert.throws(() => executeFixedDockerPreparationStep({ ...next, step: 'inventory' }, () => {
      called = true; return captured({})
    }), /PREPARATION_PREVIOUS_(STEP_REJECTED|RAW_MISMATCH)/)
    assert.equal(called, false)
  }
})

it('step receipt and one-shot claim prevent retrying or replaying a failed invocation', () => {
  const { options } = fixture()
  executeFixedDockerPreparationStep({ ...options, step: 'transport' }, transportCapture)
  let calls = 0
  executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => { calls++; return captured({}, '', 1) })
  assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => { calls++; return captured({}) }),
    /PREPARATION_STEP_ALREADY_RECORDED/)
  assert.equal(calls, 1)
})

it('failed pinned Worker child preserves the safe first error and stops before hello', () => {
  const { options } = fixture()
  executeFixedDockerPreparationStep({ ...options, step: 'transport' }, transportCapture)
  const inventory = { ...transportReport(), protocol: 'causetrail-user-socket-inventory-v1',
    status: 'PASS_READONLY_USER_SOCKET_INVENTORY', commandCount: 4, socketAccessVerified: true, engineVerified: true,
    identity: { ...transportReport().identity, groups: [1000, 986] },
    inventory: { imageId: 'sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413',
      endpoint: 'unix:///var/run/docker.sock', daemonId: 'SYNTHETIC_DAEMON' } }
  executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => captured(inventory))
  let exportCalls = 0
  executeFixedDockerPreparationStep({ ...options, step: 'export-node' }, (_file, argv) => {
    exportCalls++
    if (exportCalls === 1) {
      assert.ok(argv.includes('--expected-access'))
      return captured({ status: 'EXTRACTED_TEST_ONLY', imageId: inventory.inventory.imageId, uid: 1000,
        endpoint: inventory.inventory.endpoint, daemonId: inventory.inventory.daemonId, dockerAccess: 'USER_SOCKET',
        containerStarted: false, containerCleanup: 'REMOVED_AND_ABSENT', exportTemporaryFileCleanup: 'REMOVED', nodeSha256: 'a'.repeat(64) })
    }
    return captured({ status: 'BOUND_TEST_ONLY_RUNTIME', deployment: { workerSha256: options.package.workerBundle.sha256,
      nodeSha256: 'a'.repeat(64) }, formalAcceptance: 'NOT_VERIFIED', liveEnabled: false })
  })
  const error = 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock'
  const result = executeFixedDockerPreparationStep({ ...options, step: 'worker' }, () => captured({
    status: 'STOP_NO_CONTAINER_AUTHORIZED', firstUnderlyingError: error, exitCode: 1,
    evidence: path.join(options.evidenceRoot, 'worker-readback', 'READONLY_PREFLIGHT.json') }, '', 1))
  assert.equal(result.status, 'STOP')
  assert.equal(result.firstUnderlyingError, error)
  let invoked = false
  assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'hello' }, () => {
    invoked = true; return captured({})
  }), /PREPARATION_PREVIOUS_STEP_REJECTED/)
  assert.equal(invoked, false)
})

it('an externally timed out extraction never claims cleanup and blocks Worker', () => {
  const { options } = fixture()
  executeFixedDockerPreparationStep({ ...options, step: 'transport' }, transportCapture)
  executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => captured({
    ...transportReport(), protocol: 'causetrail-user-socket-inventory-v1', status: 'PASS_READONLY_USER_SOCKET_INVENTORY',
    commandCount: 4, socketAccessVerified: true, engineVerified: true,
    identity: { ...transportReport().identity, groups: [1000, 986] }, inventory: {
      endpoint: 'unix:///var/run/docker.sock', imageId: 'sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413' } }))
  const result = executeFixedDockerPreparationStep({ ...options, step: 'export-node' }, (_file, _argv, timeout) => {
    assert.equal(timeout, 180000)
    return { status: null, signal: 'SIGTERM', error: Object.assign(new Error('SYNTHETIC_TIMEOUT'), { code: 'ETIMEDOUT' }),
      stdout: Buffer.from('SYNTHETIC_PARTIAL_OUTPUT'), stderr: Buffer.alloc(0) }
  })
  assert.equal(result.status, 'STOP')
  assert.equal(result.resourceCleanup, 'NOT_CONFIRMED')
  assert.equal(result.firstUnderlyingError, 'PREPARATION_CHILD_TIMEOUT_CLEANUP_NOT_CONFIRMED')
  assert.equal(result.lastInvocation.spawnCode, 'ETIMEDOUT')
  let called = false
  assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'worker' }, () => {
    called = true; return captured({})
  }), /PREPARATION_PREVIOUS_STEP_REJECTED/)
  assert.equal(called, false)
})

it('frozen real transport rejection retains both Python NO_TTY and mixed outer stderr without rerunning WSL', () => {
  const frozen = path.resolve('../outputs/causetrail-wsl-transport-closure-20261106/frozen-t0')
  const stdout = readFileSync(path.join(frozen, 'transport-python.stdout.raw'))
  const stderr = readFileSync(path.join(frozen, 'transport-python.stderr.raw'))
  assert.equal(sha(stdout), '77d2a41d3ea896754920126b1c8049ff12d2f207fdcfcfe3189dc6c5c01eb529')
  assert.equal(sha(stderr), 'b61404cfcdfdee6fd99b4e7539d15ddc3b05ea9bfd29d2737c2837e206279a6b')
  const { options } = fixture()
  let calls = 0
  const result = executeFixedDockerPreparationStep({ ...options, step: 'transport' }, () => {
    calls++; return { status: 1, stdout, stderr }
  })
  assert.equal(result.status, 'STOP')
  assert.equal(result.firstUnderlyingError, 'NO_TTY_PIPE_REQUIRED')
  assert.equal(result.failedProbe.errorCode, 'NO_TTY_PIPE_REQUIRED')
  assert.equal(result.failureEvidence.processExitCode, 1)
  assert.equal(result.failureEvidence.python.identity.controllingTTY, true)
  assert.equal(result.failureEvidence.python.commandCount, 0)
  assert.equal(result.failureEvidence.outerStderr.source, 'WSL_LAUNCH_PATH_MIXED_NOT_ATTRIBUTED')
  assert.equal(result.failureEvidence.outerStderr.rejected, true)
  assert.equal(result.failureEvidence.outerStderr.sha256, sha(stderr))
  assert.equal(calls, 1)
  let next = false
  assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, () => {
    next = true; return captured({})
  }), /PREPARATION_PREVIOUS_STEP_REJECTED/)
  assert.equal(next, false)
})

it('a good child session with the exact historical outer warning still cannot pass or authorize inventory', () => {
  const stderr = readFileSync(path.resolve('../outputs/causetrail-wsl-transport-closure-20261106/frozen-t0/transport-python.stderr.raw'))
  const { options } = fixture()
  const result = executeFixedDockerPreparationStep({ ...options, step: 'transport' }, (_file, argv) => ({
    status: 0, stdout: Buffer.from(JSON.stringify(session(argv))), stderr,
  }))
  assert.equal(result.status, 'STOP')
  assert.equal(result.failureEvidence.python.status, 'PASS_NO_NODE_WSL_TRANSPORT')
  assert.equal(result.failureEvidence.session.stderrBytes, 0)
  assert.equal(result.failureEvidence.outerStderr.rejected, true)
  assert.equal(result.firstUnderlyingError, 'UNTRUSTED_TRANSPORT_OR_CHILD_STDERR_SEE_RAW')
  assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, transportCapture), /PREPARATION_PREVIOUS_STEP_REJECTED/)
})

it('nonce, script, argv, raw bytes, session, tty and lifecycle mutations cannot produce accepted transport', () => {
  const { options } = fixture()
  let original: ReturnType<typeof session> | undefined
  executeFixedDockerPreparationStep({ ...options, step: 'transport' }, (_file, argv) => {
    original = session(argv); return captured(original)
  })
  assert.ok(original)
  const expected = { nonce: original.launchNonce, scriptSha256: original.scriptSha256, childArgv: original.child.argv }
  for (const mutate of [
    (value: any) => { value.launchNonce = '0'.repeat(32) },
    (value: any) => { value.scriptSha256 = '0'.repeat(64) },
    (value: any) => { value.child.argv.push('--different') },
    (value: any) => { value.child.stdoutSha256 = '0'.repeat(64) },
    (value: any) => { value.child.stdoutBase64 += '\n' },
    (value: any) => { value.child.reaped = false },
    (value: any) => { value.child.cleanupConfirmed = false },
    (value: any) => { value.child.signal = 15 },
    (value: any) => { value.child.timedOut = true },
    (value: any) => { value.child.exitCode = 1 },
    (value: any) => {
      const probe = JSON.parse(Buffer.from(value.child.stdoutBase64, 'base64').toString())
      probe.identity.controllingTTY = true
      const raw = Buffer.from(JSON.stringify(probe))
      Object.assign(value.child, { stdoutBase64: raw.toString('base64'), stdoutBytes: raw.length, stdoutSha256: sha(raw) })
    },
  ]) {
    const value = structuredClone(original)
    mutate(value)
    assert.throws(() => inspectTransportSessionEnvelope(value, expected), /TRANSPORT_SESSION_/)
  }
})

it('inner stderr remains separately bound and rejected while outer stderr can be empty', () => {
  const { options } = fixture()
  const result = executeFixedDockerPreparationStep({ ...options, step: 'transport' }, (_file, argv) => {
    const value = session(argv), inner = Buffer.from('SYNTHETIC_CHILD_STDERR')
    Object.assign(value.child, { stderrBase64: inner.toString('base64'), stderrBytes: inner.length, stderrSha256: sha(inner) })
    return captured(value)
  })
  assert.equal(result.status, 'STOP')
  assert.equal(result.firstUnderlyingError, 'TRANSPORT_SESSION_PROBE_REJECTED')
  assert.equal(result.failureEvidence.session.stderrSource, 'CAPTURED_LINUX_PROBE_CHILD')
  assert.equal(result.failureEvidence.session.stderrBytes, 22)
  assert.equal(result.failureEvidence.outerStderr.bytes, 0)
})

it('WSL nonzero, timeout, or malformed outer protocol cannot use an inner success as completion', () => {
  for (const failure of ['nonzero', 'timeout', 'malformed']) {
    const { options } = fixture()
    const result = executeFixedDockerPreparationStep({ ...options, step: 'transport' }, (_file, argv) => {
      const output = captured(session(argv))
      if (failure === 'nonzero') return { ...output, status: 1 }
      if (failure === 'timeout') return { ...output, status: null, signal: 'SIGTERM', error: Object.assign(new Error('SYNTHETIC_TIMEOUT'), { code: 'ETIMEDOUT' }) }
      return { ...output, stdout: Buffer.from('MALFORMED_SESSION_JSON') }
    })
    assert.equal(result.status, 'STOP')
    assert.throws(() => executeFixedDockerPreparationStep({ ...options, step: 'inventory' }, transportCapture), /PREPARATION_PREVIOUS_STEP_REJECTED/)
  }
})

it('a transport-only fixed package cannot launch inventory even after a valid transport receipt', () => {
  const { options, pkg } = fixture()
  const restricted = { ...options, package: { ...pkg, allowedSteps: ['transport'] as const } }
  assert.equal(executeFixedDockerPreparationStep({ ...restricted, step: 'transport' }, transportCapture).status, 'PASS')
  let invoked = false
  assert.throws(() => executeFixedDockerPreparationStep({ ...restricted, step: 'inventory' }, () => {
    invoked = true; return captured({})
  }), /PREPARATION_STEP_NOT_IN_FIXED_PACKAGE/)
  assert.equal(invoked, false)
})
