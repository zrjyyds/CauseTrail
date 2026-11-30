import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it, mock } from 'node:test'
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createWindowsLinuxDockerTestExecutor, bridgeSha256, inspectWindowsLinuxDockerTestInput,
  type WindowsLinuxDockerTestInput, type WindowsLinuxDockerTestResult, type WindowsLinuxDockerWorkerChannel } from '../src/execution/windows-linux-docker-bridge.js'
import { executeWindowsLinuxDockerTestRequest } from '../src/execution/windows-linux-docker-worker.js'
import type { DockerCliResult, DockerCliRunner } from '../src/execution/types.js'
import { runCommandTool } from '../src/tools/run-command.js'
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import { createInterface } from 'node:readline'
import { WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, inspectWindowsLinuxDockerWorkerDeployment,
  getWindowsLinuxDockerWorkerArguments, launchWindowsLinuxDockerTestWorker } from '../src/execution/windows-linux-docker-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

const imageId = 'sha256:' + 'a'.repeat(64), containerId = 'b'.repeat(64), endpoint = 'unix:///var/run/docker.sock'
const deployment = { distribution: 'TEST_ONLY_LINUX', nodePath: '/tmp/pinned-worker/node', nodeSha256: 'c'.repeat(64),
  workerPath: '/tmp/pinned-worker/worker.mjs', workerSha256: 'd'.repeat(64) }
const accessContract = { protocol: 'causetrail-linux-docker-access-v1' as const, linuxUser: 'zrj', uid: 1000, gid: 1000,
  requiredGroups: [986], endpoint: 'unix:///var/run/docker.sock' as const, daemonId: 'SYNTHETIC_DAEMON',
  daemonVersion: '29.9.3', architecture: 'amd64', imageId, dockerCliSha256: 'f'.repeat(64), runtimeDependencies: [] }
const output = (stdout = '', exitCode = 0): DockerCliResult => ({ exitCode, stdout, stderr: '', stdoutBytes: Buffer.byteLength(stdout),
  stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1 })

async function fixture(attack = '') {
  const selectedDeployment = attack.startsWith('bound')
    ? { ...deployment, dockerAccess: 'USER_SOCKET' as const, accessContract } : deployment
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bridge-test-'))), source = path.join(root, 'source')
  await mkdir(source)
  const content = 'export const value=42\n', events: string[] = [], abort = new AbortController()
  await writeFile(path.join(source, 'candidate.mjs'), content)
  await writeFile(path.join(source, '.env'), 'SYNTHETIC_MUST_NOT_TRANSFER')
  let created: Record<string, unknown> | undefined, startedAt: string | undefined, lastInput: WindowsLinuxDockerTestInput | undefined
  let finalResult: WindowsLinuxDockerTestResult | undefined
  const runner: DockerCliRunner = async (supplied, options) => {
    const args = supplied[0] === '--host' ? supplied.slice(2) : supplied
    if (args[0] !== 'context') assert.deepEqual(supplied.slice(0, 2), ['--host', endpoint])
    events.push('docker:' + args[0] + (args[1] === 'ls' ? ':ls' : ''))
    if (args[0] === 'context') return output(JSON.stringify(endpoint))
    if (args[0] === 'version') return output(JSON.stringify({ Os: 'linux', Version: '29.9.3', Arch: 'amd64' }))
    if (args[0] === 'info') return output(JSON.stringify(args.at(-1) === '{{json .}}'
      ? { ID: accessContract.daemonId, SecurityOptions: ['name=seccomp,profile=builtin'] } : ['name=seccomp,profile=builtin']))
    if (args[0] === 'image') return output(JSON.stringify([{ Id: imageId, Os: 'linux', Config: { Env: ['PATH=/usr/bin'], Volumes: null } }]))
    if (args[0] === 'create') {
      const get = (flag: string) => args[args.indexOf(flag) + 1]
      const mounts = args.flatMap((value, index) => value === '--mount' ? [args[index + 1]!] : []).map(value => {
        const pieces = Object.fromEntries(value.split(',').map(piece => piece.split('=')))
        return { Type: pieces.type, Source: pieces.src, Destination: pieces.dst, RW: pieces.readonly === 'false' }
      })
      const input = mounts.find(mount => mount.Destination === '/workspace')!.Source!
      assert.notEqual(input, source)
      assert.equal(await readFile(path.join(input, 'candidate.mjs'), 'utf8'), content)
      await assert.rejects(lstat(path.join(input, '.env')), { code: 'ENOENT' })
      const environment = args.flatMap((value, index) => value === '--env' ? [args[index + 1]!] : [])
      assert.equal(environment.some(value => /SYNTHETIC_MUST_NOT_TRANSFER|SUPER_SECRET|API_KEY|NODE_OPTIONS/.test(value)), false)
      created = { Id: containerId, Image: imageId, Config: { User: get('--user'), WorkingDir: '/workspace',
        Entrypoint: [get('--entrypoint')], Cmd: args.slice(args.indexOf(imageId) + 1), Env: environment, Healthcheck: { Test: ['NONE'] } },
      HostConfig: { ReadonlyRootfs: true, Privileged: false, NetworkMode: 'none', IpcMode: 'none', PidMode: '', UTSMode: '',
        UsernsMode: '', CgroupnsMode: 'private', NanoCpus: 1e9, Memory: 256 * 1024 ** 2, MemorySwap: 256 * 1024 ** 2,
        PidsLimit: 64, Ulimits: [{ Name: 'nofile', Soft: 256, Hard: 256 }], Runtime: 'runc',
        MaskedPaths: ['/proc/acpi', '/proc/kcore', '/proc/keys', '/proc/latency_stats', '/proc/timer_list', '/proc/scsi', '/sys/firmware'],
        ReadonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
        CapDrop: ['ALL'], CapAdd: null, Tmpfs: null, SecurityOpt: ['no-new-privileges'] }, Mounts: mounts }
      return output(containerId)
    }
    if (args[0] === 'container' && args[1] === 'inspect') return output(JSON.stringify([{ ...created,
      State: { Status: startedAt ? 'exited' : 'created', Running: false, ExitCode: 0,
        StartedAt: startedAt, FinishedAt: startedAt } }]))
    if (args[0] === 'start') { startedAt = new Date().toISOString(); return output(containerId) }
    if (args[0] === 'wait') { if (attack === 'cancel-running') abort.abort(); return output('0') }
    if (args[0] === 'logs') return output('SYNTHETIC_CANDIDATE_OUTPUT\n')
    if (args[0] === 'rm') { assert.equal(options.signal, undefined); return output('', attack === 'cleanup-failure' ? 1 : 0) }
    if (args[0] === 'container' && args[1] === 'ls') return output('')
    throw new Error('UNEXPECTED_OFFLINE_CLI')
  }
  let launches = 0
  const launch = (): WindowsLinuxDockerWorkerChannel => {
    launches++
    const queued: unknown[] = [], waiters: ((value: unknown) => void)[] = [], workerAbort = new AbortController()
    let resolveGo: ((value: { kind: 'GO' | 'STOP'; requestDigest: string; readyDigest?: string }) => void) | undefined
    let settleExit!: (value: { exitCode: number | null }) => void
    let disconnected = false
    const exited = new Promise<{ exitCode: number | null }>(resolve => { settleExit = resolve })
    const push = (frame: unknown) => { const waiter = waiters.shift(); if (waiter) waiter(structuredClone(frame)); else queued.push(structuredClone(frame)) }
    return { exited, receive: () => disconnected ? Promise.reject(new Error('BRIDGE_SIMULATED_DISCONNECT'))
      : queued.length ? Promise.resolve(queued.shift()) : new Promise(resolve => waiters.push(resolve)),
      terminate() { events.push('transport:terminate'); workerAbort.abort(); resolveGo?.({ kind: 'STOP', requestDigest: '' }) },
      send(raw) {
        const frame = structuredClone(raw) as { kind: 'INPUT' | 'GO' | 'STOP'; request: WindowsLinuxDockerTestInput; requestDigest: string; readyDigest?: string }
        events.push('parent:' + frame.kind)
        if (frame.kind === 'INPUT') {
          lastInput = frame.request
          void executeWindowsLinuxDockerTestRequest(frame.request, { runner, signal: workerAbort.signal,
            ...('accessContract' in selectedDeployment ? { accessContract: selectedDeployment.accessContract,
              dockerAccess: selectedDeployment.dockerAccess,
              testIdentity: { uid: 1000, gid: 1000, groups: [986, 1000], pid: 10, ppid: 9, stdinIsTTY: false } } : {}),
            onReady: async ready => {
            events.push('worker:READY')
            const go = new Promise<{ kind: 'GO' | 'STOP'; requestDigest: string; readyDigest?: string }>(resolve => { resolveGo = resolve })
            push(attack === 'ready-cross-run' ? { ...ready, runId: 'other-run' } : ready)
            return go
          } }).then(result => {
            finalResult = result; events.push('worker:RESULT')
            push({ kind: 'RESULT', result: attack === 'result-cross-run'
              ? { ...result, windowsLinuxBridge: { ...result.windowsLinuxBridge, runId: 'other-run' } }
              : attack === 'result-tampered' ? { ...result, stdout: 'SYNTHETIC_TAMPERED' }
              : attack === 'bound-result-identity' ? { ...result, windowsLinuxBridge: { ...result.windowsLinuxBridge,
                accessReadback: { ...result.windowsLinuxBridge.accessReadback, uid: 0 } } } : result })
            events.push('worker:EXIT'); settleExit({ exitCode: 0 })
          }, () => { settleExit({ exitCode: 1 }) })
        } else {
          if (attack === 'disconnect' && frame.kind === 'GO') { disconnected = true; workerAbort.abort(); return }
          if (frame.kind === 'STOP') workerAbort.abort()
          resolveGo?.({ kind: frame.kind, requestDigest: frame.requestDigest, readyDigest: attack === 'bad-go' ? '0'.repeat(64) : frame.readyDigest })
        }
      },
    }
  }
  const executor = createWindowsLinuxDockerTestExecutor({ deployment: selectedDeployment, files: [{ path: 'candidate.mjs', sha256: bridgeSha256(content) }],
    imageId, commands: { node: '/usr/bin/node' }, launch, beforeCreate: async binding => {
      events.push('parent:PRECREATE')
      assert.equal(binding.taskId, 'bridge-task'); assert.equal(binding.runId, 'bridge-run')
      assert.equal(binding.workspacePath, source); assert.equal(binding.imageId, imageId)
      assert.equal(binding.timeoutMs, 1000); assert.equal(binding.maxOutputBytes, 4096)
      assert.ok(Object.isFrozen(binding)); assert.match(binding.requestDigest, /^[a-f0-9]{64}$/)
      if (attack === 'precreate-rejected') throw new Error('ADMISSION_REJECTED_BEFORE_CREATE')
      if (attack === 'precreate-await-aborts') { await Promise.resolve(); abort.abort() }
    } })
  const request = { command: 'node', args: ['-e', 'literal; $HOME with spaces'], workingDirectory: source,
    taskId: 'bridge-task', runId: 'bridge-run', timeoutMs: 1000, maxOutputBytes: 4096, signal: abort.signal,
    environment: { MINICODE_SUPERVISOR_API_KEY: 'SUPER_SECRET', NODE_OPTIONS: '--untrusted', LANG: 'C.UTF-8',
      MINICODE_CODING_FILES: JSON.stringify({ 'candidate.mjs': content }) },
    beforeDispatch() {
      events.push('parent:GUARD')
      if (attack === 'guard-rejected') throw new Error('REVOKED')
      if (attack === 'guard-aborts') abort.abort()
    } }
  return { executor, request, events, abort, source, getInput: () => lastInput, getResult: () => finalResult, launches: () => launches }
}

it('actual command tool -> byte bridge -> existing Docker profile uses READY/GUARD/GO and cleanup readback', async () => {
  const app = await fixture()
  let captured: WindowsLinuxDockerTestResult | undefined
  const result = await runCommandTool.run({ command: 'node', args: app.request.args }, { cwd: app.source,
    command_options: { backend: 'docker', executor: app.executor, taskId: app.request.taskId, runId: app.request.runId,
      timeoutMs: 1000, maxOutputBytes: 4096, environment: app.request.environment, beforeDispatch: app.request.beforeDispatch },
    observe_command_result: value => { captured = value as WindowsLinuxDockerTestResult } })
  assert.equal(result.ok, true)
  assert.ok(captured)
  assert.deepEqual(app.getInput()!.args, app.request.args)
  assert.equal('MINICODE_SUPERVISOR_API_KEY' in app.getInput()!.environment, false)
  const order = ['parent:PRECREATE', 'parent:INPUT', 'docker:create', 'docker:container', 'worker:READY', 'parent:GUARD', 'parent:GO', 'docker:start', 'docker:rm',
    'docker:container:ls', 'worker:RESULT', 'worker:EXIT', 'transport:terminate'].map(value => app.events.indexOf(value))
  assert.equal(order.every((value, index) => value >= 0 && (!index || value > order[index - 1]!)), true)
  assert.equal(captured.windowsLinuxBridge.physicalTransport, 'INJECTED_TEST_ONLY')
  assert.equal(captured.windowsLinuxBridge.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(captured.sandbox?.proof, 'OFFLINE_DOCKER_PROTOCOL')
  assert.equal(captured.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
  await assert.rejects(lstat(captured.windowsLinuxBridge.privateWorkspace), { code: 'ENOENT' })
})

it('pre-create admission rejection and cancellation while awaiting admission launch no Worker or container', async () => {
  for (const attack of ['precreate-rejected', 'precreate-await-aborts']) {
    const app = await fixture(attack)
    await assert.rejects(app.executor.execute(app.request))
    assert.equal(app.launches(), 0)
    assert.deepEqual(app.events, ['parent:PRECREATE'])
    assert.equal(app.getInput(), undefined)
    assert.equal(app.getResult(), undefined)
  }
})

it('bound USER_SOCKET injected execution links access readback to RESULT and rejects identity tampering', async () => {
  const app = await fixture('bound')
  const result = await app.executor.execute(app.request) as WindowsLinuxDockerTestResult
  assert.equal(result.exitCode, 0)
  assert.equal(result.windowsLinuxBridge.accessReadback?.contractDigest, sha256Canonical(accessContract))
  assert.equal(result.windowsLinuxBridge.accessReadback?.uid, 1000)
  assert.deepEqual(result.windowsLinuxBridge.accessReadback?.groups, [986, 1000])
  assert.equal(result.windowsLinuxBridge.formalAcceptance, 'NOT_VERIFIED')
  const rejected = await fixture('bound-result-identity')
  await assert.rejects(rejected.executor.execute(rejected.request), /BRIDGE_CLEANUP_NOT_CONFIRMED/)
  assert.ok(rejected.events.includes('docker:rm'))
})

it('beforeDispatch cancellation never sends GO and waits for injected cleanup', async () => {
  const app = await fixture('guard-aborts')
  await assert.rejects(app.executor.execute(app.request), /BRIDGE_/)
  assert.ok(app.events.includes('parent:GUARD'))
  assert.equal(app.events.includes('parent:GO'), false, 'BRIDGE_GO_AFTER_GUARD_ABORT')
  assert.equal(app.events.includes('docker:start'), false)
  assert.equal(app.getResult()?.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
  assert.ok(app.events.indexOf('worker:EXIT') < app.events.indexOf('transport:terminate'))
})

it('late worker stderr after RESULT must reject even when the mocked launcher closes with zero', { skip: process.platform !== 'win32' }, async () => {
  for (const warning of [false, true]) {
    const app = await fixture(), events: string[] = [], stderr = Buffer.from('SYNTHETIC_LATE_WSL_WARNING')
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, kill() { child.exitCode = 1; child.emit('close', 1); return true } })
    let request: WindowsLinuxDockerTestInput, ready: Record<string, unknown>
    child.stdin.on('data', (chunk: Buffer) => {
      const frame = JSON.parse(chunk.toString())
      if (frame.kind === 'INPUT') {
        request = frame.request
        ready = { kind: 'READY', requestDigest: frame.requestDigest, deploymentDigest: request.deploymentDigest,
          taskId: request.taskId, runId: request.runId, imageId, containerId, workspacePath: app.source,
          createdReadbackDigest: 'f'.repeat(64), physicalTransport: 'INJECTED_TEST_ONLY' }
        child.stdout.write(JSON.stringify(ready) + '\n')
      } else if (frame.kind === 'GO') {
        const result = { backend: 'docker', exitCode: 0, stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0,
          stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1,
          containerId, workspacePath: app.source, cleanupStatus: 'success' }
        child.stdout.write(JSON.stringify({ kind: 'RESULT', result: { ...result, windowsLinuxBridge: {
          protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, scope: 'TEST_ONLY', proof: 'OFFLINE_BRIDGE_PROTOCOL',
          physicalTransport: 'INJECTED_TEST_ONLY', requestDigest: frame.requestDigest, deploymentDigest: request.deploymentDigest,
          taskId: request.taskId, runId: request.runId, imageId, resultDigest: sha256Canonical(result),
          readyDigest: sha256Canonical(ready), configurationDigest: null, privateWorkspace: app.source,
          workspaceCleanup: 'REMOVED', containerCleanup: 'success', formalAcceptance: 'NOT_VERIFIED', liveEnabled: false
        } } }) + '\n')
        setTimeout(() => {
          if (warning) { events.push('child:stderr'); child.stderr.write(stderr) }
          events.push('child:close'); child.exitCode = 0; child.emit('close', 0)
        }, 0)
      }
    })
    const replacement = mock.method(childProcess, 'spawn', (() => child) as unknown as typeof childProcess.spawn)
    syncBuiltinESMExports()
    try {
      const executor = createWindowsLinuxDockerTestExecutor({ deployment,
        files: [{ path: 'candidate.mjs', sha256: bridgeSha256('export const value=42\n') }], imageId,
        commands: { node: '/usr/bin/node' }, launch: value => {
          const channel = launchWindowsLinuxDockerTestWorker(value)
          return { ...channel, receive: async () => {
            const frame = await channel.receive()
            if ((frame as { kind?: string }).kind === 'RESULT') events.push('parent:RESULT')
            return frame
          } }
        } })
      const pending = executor.execute(app.request)
      if (!warning) assert.equal((await pending).exitCode, 0)
      else await assert.rejects(pending, (failure: unknown) => {
        let error = failure
        while (error instanceof Error && error.message !== 'BRIDGE_WORKER_STDERR_REJECTED') error = error.cause
        assert.ok(error instanceof Error)
        assert.deepEqual(error.cause, { streamSource: 'MIXED_WSL_PROCESS_STDERR_NOT_ATTRIBUTED',
          bytes: stderr.length, sha256: bridgeSha256(stderr), exitCode: 0, streamClosed: true })
        return true
      }, 'BRIDGE_LATE_STDERR_ACCEPTED')
      assert.equal(replacement.mock.callCount(), 1)
      assert.ok(events.indexOf('parent:RESULT') < events.indexOf('child:close'))
      if (warning) assert.ok(events.indexOf('parent:RESULT') < events.indexOf('child:stderr'))
    } finally { replacement.mock.restore(); syncBuiltinESMExports() }
  }
})

for (const attack of ['guard-rejected', 'ready-cross-run', 'bad-go', 'disconnect', 'cancel-running', 'result-cross-run', 'result-tampered', 'cleanup-failure']) {
  it(`bridge safely rejects/records ${attack} without a host fallback`, async () => {
    const app = await fixture(attack)
    if (attack === 'cleanup-failure' || attack === 'bad-go') {
      const result = await app.executor.execute(app.request) as WindowsLinuxDockerTestResult
      assert.ok(result.errorCode)
    } else await assert.rejects(app.executor.execute(app.request), /BRIDGE_/)
    assert.ok(app.getResult())
    assert.ok(app.events.includes('docker:rm'))
    if (['guard-rejected', 'ready-cross-run', 'bad-go', 'disconnect'].includes(attack)) assert.equal(app.events.includes('docker:start'), false)
    if (attack === 'cleanup-failure') assert.equal(app.getResult()!.windowsLinuxBridge.workspaceCleanup, 'PRESERVED')
    else assert.equal(app.getResult()!.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
    assert.ok(app.events.indexOf('worker:EXIT') < app.events.indexOf('transport:terminate'))
  })
}

it('bad source pin, unapproved command, pre-cancel and malformed byte payload reject before any worker', async () => {
  const app = await fixture()
  await writeFile(path.join(app.source, 'candidate.mjs'), 'changed')
  await assert.rejects(app.executor.execute(app.request), /FILE_CHANGED/)
  await assert.rejects(app.executor.execute({ ...app.request, command: 'powershell' }), /COMMAND_OR_WORKSPACE/)
  app.abort.abort()
  await assert.rejects(app.executor.execute(app.request))
  assert.equal(app.launches(), 0)
  const valid = await fixture(); await valid.executor.execute(valid.request)
  assert.throws(() => inspectWindowsLinuxDockerTestInput({ ...valid.getInput()!, scope: 'FORMAL' as 'TEST_ONLY' }), /INPUT_REJECTED/)
  assert.throws(() => inspectWindowsLinuxDockerTestInput({ ...valid.getInput()!, files: [{ path: '../escape', content: '', sha256: bridgeSha256('') }] }), /INPUT_FILE/)
  assert.throws(() => inspectWindowsLinuxDockerTestInput({ ...valid.getInput()!, environment: { API_KEY: 'SYNTHETIC' } }), /ENVIRONMENT/)
})

it('strict command tools reject the TEST_ONLY bridge before launching any worker', async () => {
  const app = await fixture()
  await assert.rejects(runCommandTool.run({ command: 'node', args: app.request.args }, { cwd: app.source,
    command_options: { backend: 'docker', executor: app.executor, requireStrictWorkspaceWrite: true,
      timeoutMs: 1000, maxOutputBytes: 4096, environment: {} } }), /STRICT_S1_UNAVAILABLE/)
  assert.equal(app.launches(), 0)
})

it('the fixed worker entry bundles offline into one Node20 ESM program', async () => {
  const built = await build({ entryPoints: [path.resolve('scripts/windows-linux-docker-worker.ts')], bundle: true,
    platform: 'node', target: 'node20', format: 'esm', write: false, logLevel: 'silent', metafile: true,
    banner: { js: 'import {createRequire as bridgeCreateRequire} from "node:module";const require=bridgeCreateRequire(import.meta.url);' } })
  assert.equal(built.outputFiles.length, 1)
  assert.ok(built.outputFiles[0]!.contents.length > 1000)
  assert.ok(built.metafile.inputs['src/execution/linux-docker-candidate.ts'])
  assert.ok(built.metafile.inputs['src/execution/windows-linux-docker-worker.ts'])
  for (const file of Object.values(built.metafile.outputs)) {
    assert.ok(file.imports.every(item => item.external && item.path.startsWith('node:')))
  }
})

it('real local Node STDIO EOF/EPIPE/GO timeout/STOP after GO enter the shared worker finally without Docker', async () => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bridge-stdio-test-'))), bundle = path.join(temp, 'worker-fixture.mjs')
  await build({ stdin: { contents: `
    import {serveWindowsLinuxDockerTestWorker} from './src/execution/windows-linux-docker-worker.ts';
    import {createStdioDockerFixture} from './test/windows-linux-docker-stdio-fixture.ts';
    process.stderr.on('error',()=>{});
    await serveWindowsLinuxDockerTestWorker({deploymentDigest:'${'e'.repeat(64)}',runner:createStdioDockerFixture(process.argv[2])})
      .catch(()=>{process.exitCode=1});
  `, resolveDir: process.cwd(), loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'esm', target: 'node20', logLevel: 'silent',
    banner: { js: 'import {createRequire as bridgeCreateRequire} from "node:module";const require=bridgeCreateRequire(import.meta.url);' } })
  for (const scenario of ['stdin-eof-ready', 'stdout-epipe-ready', 'go-timeout', 'stop-after-go']) {
    const evidence = path.join(temp, scenario + '.jsonl')
    const request: WindowsLinuxDockerTestInput = { protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, scope: 'TEST_ONLY',
      deploymentDigest: 'e'.repeat(64), requestId: 'stdio-request', taskId: 'stdio-task', runId: 'stdio-run', imageId,
      command: '/usr/bin/node', args: ['candidate.mjs'], timeoutMs: scenario === 'go-timeout' ? 100 : 1000, maxOutputBytes: 4096,
      files: [{ path: 'candidate.mjs', content: 'export const x=1\n', sha256: bridgeSha256('export const x=1\n') }], environment: {} }
    const requestDigest = sha256Canonical(request)
    const child = spawn(process.execPath, [bundle, evidence], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: temp, TMP: temp } })
    const frames: { kind: string; result?: WindowsLinuxDockerTestResult }[] = []
    let failed: Error | undefined
    const closed = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject) })
    const watchdogMs = scenario === 'go-timeout' ? 10000 : 5000
    const timer = setTimeout(() => { failed = new Error('STDIO_FIXTURE_DID_NOT_EXIT'); child.kill() }, watchdogMs)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      const frame = JSON.parse(line) as { kind: string; result?: WindowsLinuxDockerTestResult }
      frames.push(frame)
      if (frame.kind === 'READY') {
        if (scenario === 'stdin-eof-ready') child.stdin.end()
        if (scenario === 'stop-after-go') child.stdin.write(JSON.stringify({ kind: 'GO', requestDigest, readyDigest: sha256Canonical(frame) }) + '\n')
      }
    })
    child.stdin.on('error', () => undefined)
    child.stderr.resume()
    if (scenario === 'stdout-epipe-ready') child.stdout.destroy()
    child.stdin.write(JSON.stringify({ kind: 'INPUT', request, requestDigest }) + '\n')
    if (scenario === 'stop-after-go') {
      for (let tries = 0; tries < 150; tries++) {
        let current = ''
        try { current = await readFile(evidence, 'utf8') } catch { /* Wait only for this synthetic fixture. */ }
        if (current.includes('"stage":"wait:')) { child.stdin.write(JSON.stringify({ kind: 'STOP', requestDigest }) + '\n'); break }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    const code = await closed
    clearTimeout(timer); lines.close()
    assert.equal(failed, undefined)
    assert.equal(code, scenario === 'stdout-epipe-ready' ? 1 : 0, scenario)
    const events = (await readFile(evidence, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
    assert.ok(events.some(row => row.stage.startsWith('rm:')), scenario)
    assert.ok(events.some(row => row.stage === 'container:ls'), scenario)
    assert.equal(events.some(row => row.stage.startsWith('start:')), scenario === 'stop-after-go', scenario)
    const root = events.find(row => row.stage === 'private-root')!.root as string
    await assert.rejects(lstat(root), { code: 'ENOENT' })
    if (scenario !== 'stdout-epipe-ready') {
      const result = frames.find(frame => frame.kind === 'RESULT')!.result!
      assert.equal(result.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
      assert.equal(result.windowsLinuxBridge.containerCleanup, 'success')
      assert.ok(result.errorCode)
    }
  }
})

it('worker deployment pins reject trailing newlines and bind optional sudo access without executing it', () => {
  assert.throws(() => inspectWindowsLinuxDockerWorkerDeployment({ ...deployment, nodePath: deployment.nodePath + '\n' }), /DEPLOYMENT/)
  assert.throws(() => inspectWindowsLinuxDockerWorkerDeployment({ ...deployment, workerSha256: deployment.workerSha256 + '\n' }), /DEPLOYMENT/)
  const sudo = { ...deployment, dockerAccess: 'SUDO_DOCKER_TEST_ONLY' as const }
  inspectWindowsLinuxDockerWorkerDeployment(sudo)
  assert.notEqual(sha256Canonical(sudo), sha256Canonical(deployment))
})

it('USER_SOCKET launch arguments bind explicit Linux user, deployment bytes, runtime pins, and readonly mode', () => {
  const bound = { ...deployment, dockerAccess: 'USER_SOCKET' as const, accessContract: {
    protocol: 'causetrail-linux-docker-access-v1' as const, linuxUser: 'zrj', uid: 1000, gid: 1000, requiredGroups: [986],
    endpoint: 'unix:///var/run/docker.sock' as const, daemonId: 'SYNTHETIC_DAEMON', daemonVersion: '29.9.3', architecture: 'amd64',
    imageId, dockerCliSha256: 'f'.repeat(64), runtimeDependencies: [{ path: '/usr/lib/pinned-lib.so', sha256: 'e'.repeat(64) }] } }
  const args = getWindowsLinuxDockerWorkerArguments(bound, true)
  assert.deepEqual(args.slice(0, 6), ['--distribution', deployment.distribution, '--user', 'zrj', '--exec', '/usr/bin/env'])
  assert.equal(args.at(-1), '--readonly-preflight')
  const encoded = args[args.indexOf('--deployment-contract') + 1]!
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64url').toString()), bound)
  assert.ok(args.includes(sha256Canonical(bound)))
  assert.equal(args.some(arg => ['sudo', '--privileged', '-t'].includes(arg)), false)
  for (const bad of [{ ...bound, dockerAccess: 'SUDO_DOCKER_TEST_ONLY' as const },
    { ...bound, accessContract: { ...bound.accessContract, uid: 0 } },
    { ...bound, accessContract: { ...bound.accessContract, linuxUser: 'zrj\n' } },
    { ...bound, accessContract: { ...bound.accessContract, endpoint: 'unix:///run/other.sock' as 'unix:///var/run/docker.sock' } },
    { ...bound, accessContract: { ...bound.accessContract, runtimeDependencies: [{ path: '/mnt/d/untrusted', sha256: 'e'.repeat(64) }] } }]) {
    assert.throws(() => getWindowsLinuxDockerWorkerArguments(bad), /CONTRACT_/)
  }
})
