import { createHash, randomBytes } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

type Pin = Readonly<{ path: string; sha256: string }>
export type FixedDockerPreparationPackage = Readonly<{
  protocol: 'causetrail-fixed-docker-backend-package-v1'; scope: 'TEST_ONLY'; runMarker: string
  sourceRoot: string
  allowedSteps?: readonly FixedDockerPreparationStep[]
  windowsNode: Pin; windowsEntrypoint: Pin; readonlyWorkerBundle: Pin; helloBundle: Pin; workerBundle: Pin
  files: readonly Pin[]
}>
export type FixedDockerPreparationStep = 'transport' | 'inventory' | 'export-node' | 'worker' | 'hello'
type Capture = Readonly<{ status: number | null; signal?: string | null; error?: Error & { code?: string }; stdout: Buffer; stderr: Buffer }>
type Invoke = (file: string, argv: string[], timeoutMs: number) => Capture
type Artifact = Readonly<{ name: string; sha256: string }>
const stages: readonly FixedDockerPreparationStep[] = ['transport', 'inventory', 'export-node', 'worker', 'hello']
const sid = 'S-1-5-21-4275230604-61085315-700931950-1001'
const imageId = 'sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413'
const probeFile = 'scripts/causetrail-e2e/pre-node-no-tty-sudo-preflight.py'
const extractorFile = 'scripts/extract-windows-linux-docker-node.py'
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
function check(condition: unknown, code: string): asserts condition { if (!condition) throw new Error(code) }
const digest = /^[a-f0-9]{64}(?![\s\S])/
const safeErrors = new Set(['permission denied while trying to connect to the docker API at unix:///var/run/docker.sock',
  'LINUX_DOCKER_GROUP_REQUIRED', 'WINDOWS_SID_BINDING_REJECTED', 'LINUX_IDENTITY_REJECTED', 'NO_TTY_PIPE_REQUIRED',
  'FIXED_LINUX_ENVIRONMENT_REQUIRED', 'FIXED_UNIX_ENDPOINT_REQUIRED', 'FIXED_DOCKER_SERVER_REQUIRED',
  'DOCKER_DAEMON_INVENTORY_REJECTED', 'DOCKER_IMAGE_INVENTORY_REJECTED', 'DOCKER_CLI_FILE_SOURCE_REJECTED',
  'USER_SOCKET_DOCKER_TIMEOUT', 'CONTEXT_OUTPUT_LIMIT', 'USER_SOCKET_CONTEXT_NOT_CONFIRMED',
  'UNREVIEWED_STDERR_SEE_FROZEN_EVIDENCE', 'PRE_NODE_SCRIPT_PIN_OR_ENTRY_REJECTED',
  'WORKER_READBACK_REJECTED', 'UNTRUSTED_WSL_OR_WORKER_STDERR_SEE_RAW_EVIDENCE',
  'FIXED_DOCKER_CLI_REQUIRED', 'FIXED_UNIX_DOCKER_ENDPOINT_REQUIRED', 'FIXED_DOCKER_DAEMON_REQUIRED',
  'FIXED_DOCKER_SERVER_REQUIRED', 'DOCKER_COMMAND_TIMEOUT', 'DOCKER_COMMAND_REJECTED',
  'UNREVIEWED_DOCKER_STDERR_SEE_RAW', 'DOCKER_CLI_SOURCE_REJECTED'])
const parse = (bytes: Buffer) => JSON.parse(bytes.toString('utf8'))
const sessionProtocol = 'causetrail-wsl-transport-session-v1'

/** This authenticates ordinary TEST_ONLY bytes, never formal execution authority.
 * Outer stderr is outside the captured child and remains a mixed, rejected stream. */
export function inspectTransportSessionEnvelope(value: any, expected: Readonly<{
  nonce: string; scriptSha256: string; childArgv: readonly string[]
}>) {
  check(value?.protocol === sessionProtocol && value.launchNonce === expected.nonce
    && value.scriptSha256 === expected.scriptSha256 && value.windowsSid === sid
    && value.dockerCommandsExecuted === 0 && value.scope === 'TRANSPORT_ONLY'
    && value.formalAcceptance === 'NOT_VERIFIED' && value.liveEnabled === false,
  'TRANSPORT_SESSION_BINDING_REJECTED')
  const child = value.child
  check(child && JSON.stringify(child.argv) === JSON.stringify(expected.childArgv)
    && Number.isSafeInteger(child.pid) && child.pid > 0 && child.reaped === true
    && child.timedOut === false && child.signal === null && child.exitCode === 0 && child.cleanupConfirmed === true,
  'TRANSPORT_SESSION_LIFECYCLE_REJECTED')
  const decode = (kind: 'stdout' | 'stderr') => {
    check(typeof child[kind + 'Base64'] === 'string' && child[kind + 'Base64'].length <= 87384,
      'TRANSPORT_SESSION_OUTPUT_LIMIT')
    const bytes = Buffer.from(child[kind + 'Base64'], 'base64')
    check(bytes.toString('base64') === child[kind + 'Base64'] && bytes.length <= 65536
      && bytes.length === child[kind + 'Bytes'] && sha(bytes) === child[kind + 'Sha256'],
    'TRANSPORT_SESSION_RAW_BINDING_REJECTED')
    return bytes
  }
  const stdout = decode('stdout'), stderr = decode('stderr'), probe = parse(stdout)
  check(value.status === 'PASS_SESSION_TRANSPORT' && stderr.length === 0
    && probe?.protocol === 'causetrail-no-node-wsl-transport-v1'
    && probe.status === 'PASS_NO_NODE_WSL_TRANSPORT' && probe.windowsSid === sid
    && probe.launchNonce === expected.nonce && probe.scriptSha256 === expected.scriptSha256
    && probe.isolatedPython === 1 && probe.dontWriteBytecode === true
    && probe.identity?.pid === child.pid && probe.identity?.sessionId === child.pid
    && probe.identity?.processGroupId === child.pid && probe.identity?.ppid === value.parentIdentity?.pid
    && probe.identity?.controllingTTY === false && probe.identity?.stdinFdType === 'PIPE'
    && probe.identity?.stdinIsTTY === false && probe.identity?.stdoutIsTTY === false && probe.identity?.stderrIsTTY === false
    && value.parentIdentity?.uid === 1000 && value.parentIdentity?.gid === 1000
    && value.parentIdentity?.user === 'zrj' && probe.commandCount === 0
    && probe.dockerCommandsExecuted === 0 && probe.authenticationPrompts === 0 && probe.containersCreated === 0
    && probe.nodeRuntimeUsed === false && probe.workerVerified === false && probe.formalAcceptance === 'NOT_VERIFIED'
    && probe.liveEnabled === false && probe.physicalTransport === 'WSL_REAL_PRE_NODE_PYTHON',
  'TRANSPORT_SESSION_PROBE_REJECTED')
  return { probe, stdout, stderr }
}
const ordinary = (filename: string) => {
  const stat = lstatSync(filename)
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && realpathSync(filename) === filename, 'PREPARATION_FILE_REDIRECTED')
  return readFileSync(filename)
}
const wslPath = (filename: string) => {
  check(/^[A-Za-z]:\\[^\x00-\x1f\x7f]*(?![\s\S])/.test(filename), 'PREPARATION_WINDOWS_PATH_REQUIRED')
  return '/mnt/' + filename[0]!.toLowerCase() + '/' + filename.slice(3).replaceAll('\\', '/')
}

/** Ordinary pins bind this TEST_ONLY package. They do not grant formal installation or Task authority. */
export function inspectFixedDockerPreparationPackage(value: FixedDockerPreparationPackage, sourceRoot: string): void {
  check(value.protocol === 'causetrail-fixed-docker-backend-package-v1' && value.scope === 'TEST_ONLY'
    && /^[a-f0-9]{24}(?![\s\S])/.test(value.runMarker) && Array.isArray(value.files)
    && value.sourceRoot === sourceRoot && path.isAbsolute(sourceRoot) && realpathSync(sourceRoot) === sourceRoot
    && lstatSync(sourceRoot).isDirectory() && !/[\x00-\x1f\x7f]/.test(sourceRoot), 'PREPARATION_PACKAGE_REJECTED')
  check(value.allowedSteps === undefined || (Array.isArray(value.allowedSteps)
    && JSON.stringify(value.allowedSteps) === '["transport"]'), 'PREPARATION_STEP_SCOPE_REJECTED')
  for (const pin of [value.windowsNode, value.windowsEntrypoint, value.readonlyWorkerBundle, value.helloBundle, value.workerBundle]) {
    check(path.isAbsolute(pin.path) && digest.test(pin.sha256) && sha(ordinary(pin.path)) === pin.sha256, 'PREPARATION_PIN_MISMATCH')
  }
  check(new Set(value.files.map(pin => pin.path)).size === value.files.length, 'PREPARATION_DUPLICATE_PIN')
  for (const pin of value.files) {
    check(pin.path.split(/[\\/]/).every((part: string) => part && part !== '.' && part !== '..') && !path.isAbsolute(pin.path)
      && !/[\x00-\x1f\x7f:]/.test(pin.path), 'PREPARATION_SOURCE_PATH_REJECTED')
    check(digest.test(pin.sha256) && sha(ordinary(path.join(sourceRoot, pin.path))) === pin.sha256, 'PREPARATION_SOURCE_PIN_MISMATCH')
  }
  for (const required of [probeFile, extractorFile, 'scripts/causetrail-e2e/ReadOnly-Worker-Preflight.ts',
    'scripts/run-windows-linux-docker-smoke.ts', 'scripts/causetrail-e2e/Invoke-DockerBackendPreparation.ts']) {
    check(value.files.some(pin => pin.path === required), 'PREPARATION_REQUIRED_PIN_MISSING')
  }
}

const wslArguments = (pythonArgs: string[]) => ['--distribution', 'Ubuntu', '--user', 'zrj', '--exec', '/usr/bin/env', '-i',
  'PATH=/usr/bin:/bin', 'LANG=C.UTF-8', 'HOME=/tmp', '/usr/bin/python3', '-I', '-B', ...pythonArgs]

// Only a verified Node extraction and the pinned Worker are used. sharedObjects
// describes this Node process; it is not a complete dynamic-loader trust proof.
const bindRuntime = String.raw`
import base64,hashlib,json,os,pathlib,stat,subprocess,sys
r=json.loads(base64.b64decode(sys.argv[1])); i=json.loads(base64.b64decode(sys.argv[2]))
bundle=pathlib.Path(sys.argv[3]); expected=sys.argv[4]
root=pathlib.Path(r['privateRoot']); assert root.parent==pathlib.Path('/tmp') and root.name.startswith('causetrail-node-test-only-')
assert root.resolve()==root and not root.is_symlink() and root.stat().st_uid==os.getuid()==1000 and stat.S_IMODE(root.stat().st_mode)==0o700
assert r['status']=='EXTRACTED_TEST_ONLY' and r['containerStarted'] is False and r['containerCleanup']=='REMOVED_AND_ABSENT' and r['exportTemporaryFileCleanup']=='REMOVED'
node=pathlib.Path(r['nodePath']); assert node.parent==root and node.name=='node'
s=node.lstat(); assert stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_uid==1000 and node.resolve()==node
assert hashlib.sha256(node.read_bytes()).hexdigest()==r['nodeSha256']
b=bundle.lstat(); assert stat.S_ISREG(b.st_mode) and b.st_nlink==1 and not bundle.is_symlink()
content=bundle.read_bytes(); assert hashlib.sha256(content).hexdigest()==expected
observed=subprocess.run([str(node),'-e','process.stdout.write(JSON.stringify({sharedObjects:process.report.getReport().sharedObjects,nodeVersion:process.version}))'],stdin=subprocess.DEVNULL,capture_output=True,timeout=10,check=False,env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','HOME':str(root)})
assert observed.returncode==0 and not observed.stderr and len(observed.stdout)<65536
report=json.loads(observed.stdout); assert report['nodeVersion']==r['nodeVersion'] and isinstance(report['sharedObjects'],list)
dependencies=[]
for name in sorted(set(report['sharedObjects'])):
 if not pathlib.Path(name).is_absolute(): continue
 f=pathlib.Path(name).resolve(); s=f.lstat(); assert stat.S_ISREG(s.st_mode) and s.st_nlink==1
 dependencies.append({'path':str(f),'sha256':hashlib.sha256(f.read_bytes()).hexdigest()})
assert len(dependencies)<=32
worker=root/'worker.mjs'
with worker.open('xb') as f:f.write(content)
os.chmod(worker,0o700)
contract={'protocol':'causetrail-linux-docker-access-v1','linuxUser':'zrj','uid':1000,'gid':1000,'requiredGroups':[986], 'endpoint':i['endpoint'],'daemonId':i['daemonId'],'daemonVersion':i['daemonVersion'],'architecture':i['architecture'],'imageId':i['imageId'],'dockerCliSha256':i['dockerCli']['sha256'],'runtimeDependencies':dependencies}
d={'distribution':'Ubuntu','nodePath':str(node),'nodeSha256':r['nodeSha256'],'workerPath':str(worker),'workerSha256':expected,'dockerAccess':'USER_SOCKET','accessContract':contract}
with (root/'deployment.json').open('x') as f:json.dump(d,f,indent=2)
print(json.dumps({'status':'BOUND_TEST_ONLY_RUNTIME','deployment':d,'sharedObjectsObservationSha256':hashlib.sha256(observed.stdout).hexdigest(),'runtimeDependencyCoverage':'OBSERVED_NODE_SHARED_OBJECTS_ONLY','formalAcceptance':'NOT_VERIFIED','liveEnabled':False}))
`

/** Each invocation runs one fixed step. Previous raw bytes and the same package/marker
 * must match before any child starts. No step applies a group or retries a failure. */
export function executeFixedDockerPreparationStep(options: Readonly<{
  step: FixedDockerPreparationStep; package: FixedDockerPreparationPackage; packageSha256: string; sourceRoot: string; evidenceRoot: string
}>, invoke: Invoke) {
  const { step, package: pkg, packageSha256, sourceRoot, evidenceRoot } = options
  inspectFixedDockerPreparationPackage(pkg, sourceRoot)
  check(stages.includes(step) && digest.test(packageSha256), 'PREPARATION_STEP_REJECTED')
  check(pkg.allowedSteps === undefined || pkg.allowedSteps.includes(step), 'PREPARATION_STEP_NOT_IN_FIXED_PACKAGE')
  const parent = path.dirname(evidenceRoot)
  check(realpathSync(parent) === parent && !lstatSync(parent).isSymbolicLink(), 'PREPARATION_EVIDENCE_PARENT_REJECTED')
  let previousSha256: string | null = null
  const prior: Record<string, any> = {}
  if (step === 'transport') mkdirSync(evidenceRoot, { recursive: false })
  else {
    check(realpathSync(evidenceRoot) === evidenceRoot && lstatSync(evidenceRoot).isDirectory(), 'PREPARATION_EVIDENCE_ROOT_REJECTED')
    for (const previous of stages.slice(0, stages.indexOf(step))) {
      const bytes = ordinary(path.join(evidenceRoot, previous + '.json')), record = parse(bytes)
      check(record.status === 'PASS' && record.step === previous && record.packageSha256 === packageSha256
        && record.runMarker === pkg.runMarker && record.evidenceRoot === evidenceRoot
        && record.previousReceiptSha256 === previousSha256 && Array.isArray(record.artifacts), 'PREPARATION_PREVIOUS_STEP_REJECTED')
      for (const artifact of record.artifacts as Artifact[]) {
        check(/^[A-Za-z0-9_.-]+(?![\s\S])/.test(artifact.name) && digest.test(artifact.sha256)
          && sha(ordinary(path.join(evidenceRoot, artifact.name))) === artifact.sha256,
          'PREPARATION_PREVIOUS_RAW_MISMATCH')
      }
      previousSha256 = sha(bytes); prior[previous] = record
    }
  }
  check(!existsSync(path.join(evidenceRoot, step + '.json')), 'PREPARATION_STEP_ALREADY_RECORDED')
  writeFileSync(path.join(evidenceRoot, step + '.claim'), pkg.runMarker, { flag: 'wx' })
  const artifacts: Artifact[] = []
  const report: Record<string, any> = { protocol: 'causetrail-fixed-docker-backend-step-v1', step, status: 'STOP',
    runMarker: pkg.runMarker, packageSha256, evidenceRoot, previousReceiptSha256: previousSha256,
    artifacts, scope: 'TEST_ONLY', formalAcceptance: 'NOT_VERIFIED', liveEnabled: false, modelCalls: 0 }
  const capture = (label: string, executable: string, args: string[], timeout = 40000, pythonProtocol?: string) => {
    const result = invoke(executable, args, timeout)
    for (const [suffix, bytes] of [['stdout', result.stdout], ['stderr', result.stderr]] as const) {
      const name = step + '-' + label + '.' + suffix + '.raw'
      writeFileSync(path.join(evidenceRoot, name), bytes, { flag: 'wx' }); artifacts.push({ name, sha256: sha(bytes) })
    }
    report.lastInvocation = { executable, args, exitCode: result.status, signal: result.signal ?? null,
      spawnError: result.error?.name ?? null, spawnCode: result.error?.code === 'ETIMEDOUT' ? 'ETIMEDOUT' : null,
      stdoutSha256: sha(result.stdout), stderrSha256: sha(result.stderr) }
    report.failureEvidence = { processExitCode: result.status, signal: result.signal ?? null,
      spawnError: result.error?.name ?? null, stdoutSha256: sha(result.stdout), stderrSha256: sha(result.stderr),
      outerStderr: { source: executable === 'C:\\Windows\\System32\\wsl.exe'
        ? 'WSL_LAUNCH_PATH_MIXED_NOT_ATTRIBUTED' : 'WINDOWS_CHILD_PIPE',
      bytes: result.stderr.length, sha256: sha(result.stderr), rejected: result.stderr.length !== 0,
      evidence: step + '-' + label + '.stderr.raw' } }
    if (['extract', 'hello'].includes(label) && (result.status !== 0 || result.signal || result.error || result.stderr.length)) {
      report.resourceCleanup = 'NOT_CONFIRMED'
      if (result.error?.code === 'ETIMEDOUT') report.firstUnderlyingError = 'PREPARATION_CHILD_TIMEOUT_CLEANUP_NOT_CONFIRMED'
    }
    if (pythonProtocol || label === 'worker') {
      try {
        const observed = parse(result.stdout)
        let failure = observed
        if (observed.protocol === sessionProtocol) {
          const bytes = Buffer.from(observed.child?.stdoutBase64 ?? '', 'base64')
          // Diagnostic preservation is independent of acceptance. A rejected
          // envelope or outer stderr never becomes a successful transport.
          if (bytes.length <= 65536 && sha(bytes) === observed.child?.stdoutSha256) failure = parse(bytes)
          else failure = null
        }
        if (failure?.protocol === 'causetrail-no-node-wsl-transport-v1'
          && failure.windowsSid === sid && ['STOP_PRE_NODE_PREFLIGHT', 'PASS_NO_NODE_WSL_TRANSPORT'].includes(failure.status)) {
          report.failureEvidence.python = { status: failure.status,
            errorCode: safeErrors.has(failure.errorCode) ? failure.errorCode : failure.errorCode ? 'UNREVIEWED_PYTHON_ERROR_SEE_RAW' : null,
            firstUnderlyingError: safeErrors.has(failure.firstUnderlyingError) ? failure.firstUnderlyingError : null,
            identity: { uid: failure.identity?.uid ?? null, gid: failure.identity?.gid ?? null,
              user: failure.identity?.user === 'zrj' ? 'zrj' : 'UNREVIEWED_IDENTITY',
              pid: failure.identity?.pid ?? null, ppid: failure.identity?.ppid ?? null,
              sessionId: failure.identity?.sessionId ?? null, processGroupId: failure.identity?.processGroupId ?? null,
              controllingTTY: failure.identity?.controllingTTY ?? null,
              stdinFdType: failure.identity?.stdinFdType === 'PIPE' ? 'PIPE' : 'OTHER' },
            dockerCommandsExecuted: failure.dockerCommandsExecuted ?? null, commandCount: failure.commandCount ?? null,
            evidence: step + '-' + label + '.stdout.raw', authority: 'OBSERVATION_ONLY_NOT_ACCEPTANCE' }
        }
        if (observed.protocol === sessionProtocol) {
          report.failureEvidence.session = { status: observed.status, timedOut: observed.child?.timedOut ?? null,
            childExitCode: observed.child?.exitCode ?? null, childSignal: observed.child?.signal ?? null,
            reaped: observed.child?.reaped ?? false, stderrSource: 'CAPTURED_LINUX_PROBE_CHILD',
            stderrSha256: observed.child?.stderrSha256 ?? null, stderrBytes: observed.child?.stderrBytes ?? null }
        }
        if (((failure?.protocol === (pythonProtocol === sessionProtocol ? 'causetrail-no-node-wsl-transport-v1' : pythonProtocol)
            && ['STOP_PRE_NODE_PREFLIGHT', 'FAILED'].includes(failure.status))
          || (label === 'worker' && failure?.status === 'STOP_NO_CONTAINER_AUTHORIZED'
            && failure.evidence === path.join(evidenceRoot, 'worker-readback', 'READONLY_PREFLIGHT.json')))
          && safeErrors.has(failure.firstUnderlyingError)) {
          report.firstUnderlyingError = failure.firstUnderlyingError
          report.failedProbe = { exitCode: failure.exitCode ?? null, identity: failure.identity ?? null,
            commandCount: failure.commandCount, errorCode: failure.errorCode ?? null,
            evidence: step + '-' + label + '.stdout.raw' }
        }
      } catch { /* Unknown output stays in raw evidence and cannot become a trusted summary. */ }
    }
    check(result.status === 0 && !result.signal && !result.error && result.stderr.length === 0,
      result.stderr.length ? 'UNTRUSTED_TRANSPORT_OR_CHILD_STDERR_SEE_RAW' : 'PREPARATION_CHILD_FAILED_SEE_RAW')
    return result.stdout
  }
  const saveBytes = (name: string, bytes: Buffer) => {
    writeFileSync(path.join(evidenceRoot, name), bytes, { flag: 'wx' }); artifacts.push({ name, sha256: sha(bytes) })
  }
  const save = (name: string, value: unknown) => saveBytes(name, Buffer.from(JSON.stringify(value, null, 2) + '\n'))
  try {
    if (step === 'transport' || step === 'inventory') {
      const mode = step === 'transport' ? 'TRANSPORT_ONLY' : 'USER_SOCKET_INVENTORY'
      const protocol = step === 'transport' ? 'causetrail-no-node-wsl-transport-v1' : 'causetrail-user-socket-inventory-v1'
      const pin = pkg.files.find(value => value.path === probeFile)!
      const probePath = wslPath(path.join(sourceRoot, probeFile))
      const probeArgs = [probePath, '--expected-sha256', pin.sha256, '--windows-sid', sid, '--docker-access', mode]
      const nonce = randomBytes(16).toString('hex')
      const args = step === 'transport' ? [...probeArgs, '--session-bootstrap', '--launch-nonce', nonce] : probeArgs
      const observed = parse(capture('python', 'C:\\Windows\\System32\\wsl.exe', wslArguments(args), 40000,
        step === 'transport' ? sessionProtocol : protocol))
      let result = observed
      if (step === 'transport') {
        const inspected = inspectTransportSessionEnvelope(observed, { nonce, scriptSha256: pin.sha256,
          childArgv: ['/usr/bin/python3', '-I', '-B', ...probeArgs, '--launch-nonce', nonce] })
        report.session = observed
        const innerOut = 'transport-probe.stdout.raw', innerErr = 'transport-probe.stderr.raw'
        saveBytes(innerOut, inspected.stdout); saveBytes(innerErr, inspected.stderr)
        result = inspected.probe
      }
      check(result.status === (step === 'transport' ? 'PASS_NO_NODE_WSL_TRANSPORT' : 'PASS_READONLY_USER_SOCKET_INVENTORY')
        && result.protocol === protocol
        && result.physicalTransport === 'WSL_REAL_PRE_NODE_PYTHON' && result.windowsSid === sid
        && result.identity?.uid === 1000 && result.identity?.gid === 1000 && result.identity?.user === 'zrj'
        && result.identity?.stdinIsTTY === false && result.identity?.stdoutIsTTY === false && result.identity?.stderrIsTTY === false
        && result.identity?.controllingTTY === false && result.identity?.stdinFdType === 'PIPE'
        && result.containersCreated === 0 && result.nodeRuntimeUsed === false && result.workerVerified === false
        && result.formalAcceptance === 'NOT_VERIFIED' && result.liveEnabled === false, 'PREPARATION_PYTHON_RECEIPT_REJECTED')
      check(result.commandCount === (step === 'transport' ? 0 : 4), 'PREPARATION_COMMAND_COUNT_REJECTED')
      if (step === 'inventory') check(result.inventory?.imageId === imageId && result.inventory?.endpoint === 'unix:///var/run/docker.sock'
        && result.socketAccessVerified === true && result.engineVerified === true && result.identity.groups.includes(986), 'PREPARATION_INVENTORY_REJECTED')
      report.readback = result
    } else if (step === 'export-node') {
      const extracted = parse(capture('extract', 'C:\\Windows\\System32\\wsl.exe', wslArguments([
        wslPath(path.join(sourceRoot, extractorFile)), '--execute-authorized-test-only', '--docker-access', 'USER_SOCKET',
        '--expected-access', Buffer.from(JSON.stringify(prior.inventory.readback.inventory)).toString('base64')]),
      180000, 'causetrail-linux-node-extraction-test-only-v1'))
      check(extracted.status === 'EXTRACTED_TEST_ONLY' && extracted.imageId === imageId && extracted.uid === 1000
        && extracted.endpoint === 'unix:///var/run/docker.sock' && extracted.daemonId === prior.inventory.readback.inventory.daemonId
        && extracted.dockerAccess === 'USER_SOCKET' && extracted.containerStarted === false
        && extracted.containerCleanup === 'REMOVED_AND_ABSENT' && extracted.exportTemporaryFileCleanup === 'REMOVED', 'PREPARATION_EXTRACTION_REJECTED')
      report.extraction = extracted
      const bound = parse(capture('bind', 'C:\\Windows\\System32\\wsl.exe', wslArguments(['-c', bindRuntime,
        Buffer.from(JSON.stringify(extracted)).toString('base64'), Buffer.from(JSON.stringify(prior.inventory.readback.inventory)).toString('base64'),
        wslPath(pkg.workerBundle.path), pkg.workerBundle.sha256])))
      check(bound.status === 'BOUND_TEST_ONLY_RUNTIME' && bound.deployment?.workerSha256 === pkg.workerBundle.sha256
        && bound.deployment?.nodeSha256 === extracted.nodeSha256 && bound.formalAcceptance === 'NOT_VERIFIED' && bound.liveEnabled === false,
      'PREPARATION_RUNTIME_BINDING_REJECTED')
      save('deployment.json', bound.deployment); report.runtime = bound
    } else if (step === 'worker') {
      const destination = path.join(evidenceRoot, 'worker-readback')
      capture('worker', pkg.windowsNode.path, [pkg.readonlyWorkerBundle.path, '--execute-after-new-approval', path.join(evidenceRoot, 'deployment.json'), destination])
      const readback = parse(ordinary(path.join(destination, 'READONLY_PREFLIGHT.json')))
      const stdout = ordinary(path.join(destination, 'WORKER_STDOUT.raw')), stderr = ordinary(path.join(destination, 'WORKER_STDERR.raw'))
      saveBytes('worker-original.stdout.raw', stdout); saveBytes('worker-original.stderr.raw', stderr)
      check(readback.stdoutSha256 === sha(stdout) && readback.stderrSha256 === sha(stderr)
        && readback.stdoutBytes === stdout.length && readback.stderrBytes === stderr.length && stderr.length === 0
        && JSON.stringify(parse(stdout)) === JSON.stringify(readback.receipt), 'PREPARATION_WORKER_RAW_BINDING_REJECTED')
      check(readback.status === 'PASS_READONLY_USER_SOCKET_WORKER' && readback.stderrBytes === 0
        && readback.formalAcceptance === 'NOT_VERIFIED' && readback.liveEnabled === false, 'PREPARATION_WORKER_READBACK_REJECTED')
      save('worker-readback.json', readback); report.readback = readback
    } else {
      const destination = path.join(evidenceRoot, 'hello-readback-' + pkg.runMarker)
      capture('hello', pkg.windowsNode.path, [pkg.helloBundle.path, '--execute-authorized-test-only', path.join(evidenceRoot, 'deployment.json'), destination], 60000)
      const readback = parse(ordinary(path.join(destination, 'BRIDGE_SMOKE.json')))
      check(readback.status === 'PASS_TEST_ONLY_BRIDGE_SMOKE' && readback.guardCalls === 1 && readback.result?.exitCode === 0
        && readback.runId === 'bridge-smoke-hello-readback-' + pkg.runMarker
        && readback.result?.cleanupStatus === 'success' && readback.result?.windowsLinuxBridge?.workspaceCleanup === 'REMOVED'
        && readback.formalAcceptance === 'NOT_VERIFIED' && readback.liveEnabled === false, 'PREPARATION_HELLO_READBACK_REJECTED')
      save('hello-readback.json', readback); report.readback = readback
      report.bridgeEvidenceCoverage = 'VALIDATED_RESULT_RECEIPT_ONLY_NO_RAW_CHANNEL_TRANSCRIPT'
    }
    report.status = 'PASS'
  } catch (failure) {
    report.firstUnderlyingError ??= failure instanceof Error && /^[A-Z0-9_]+(?![\s\S])/.test(failure.message)
      ? failure.message : 'PREPARATION_UNCLASSIFIED_FAILURE_SEE_RAW'
  }
  writeFileSync(path.join(evidenceRoot, step + '.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  return report
}

function main() {
  const [consent, stepFlag, step, packageFlag, packageFile, digestFlag, expectedDigest, evidenceFlag, evidenceRoot] = process.argv.slice(2)
  check(process.argv.length === 11 && consent === '--execute-after-new-approval' && stepFlag === '--step'
    && packageFlag === '--package' && digestFlag === '--expected-package-sha256' && evidenceFlag === '--evidence-root'
    && stages.includes(step as FixedDockerPreparationStep) && process.platform === 'win32', 'EXPLICIT_FIXED_STEP_APPROVAL_REQUIRED')
  const identity = execFileSync('C:\\Windows\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  check(identity.includes('"' + sid + '"'), 'SID1001_REQUIRED')
  const elevated = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'], { encoding: 'utf8' })
  check(elevated.trim() === 'False', 'NON_ELEVATED_REQUIRED')
  const bytes = ordinary(packageFile!)
  check(sha(bytes) === expectedDigest, 'PREPARATION_APPROVED_PACKAGE_DIGEST_REQUIRED')
  const pkg = parse(bytes) as FixedDockerPreparationPackage
  check(pkg.windowsNode.path === process.execPath && pkg.windowsEntrypoint.path === fileURLToPath(import.meta.url), 'PREPARATION_FIXED_WINDOWS_RUNTIME_REQUIRED')
  const pinnedSourceRoot = pkg.sourceRoot
  const report = executeFixedDockerPreparationStep({ step: step as FixedDockerPreparationStep, package: pkg, packageSha256: expectedDigest!,
    sourceRoot: pinnedSourceRoot, evidenceRoot: path.resolve(evidenceRoot!) }, (file, argv, timeoutMs) => {
    const result = spawnSync(file, argv, { windowsHide: true, cwd: pinnedSourceRoot, stdio: ['pipe', 'pipe', 'pipe'], input: '', timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, WSLENV: '' } })
    return { ...result, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr ?? Buffer.alloc(0) }
  })
  console.log(JSON.stringify({ step, status: report.status, firstUnderlyingError: report.firstUnderlyingError ?? null,
    failureEvidence: report.failureEvidence ?? null,
    evidence: path.join(path.resolve(evidenceRoot!), step + '.json') }))
  if (report.status !== 'PASS') process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (failure) { console.error(failure instanceof Error && /^[A-Z0-9_]+(?![\s\S])/.test(failure.message) ? failure.message : 'PREPARATION_ENTRY_REFUSED'); process.exitCode = 1 }
}
