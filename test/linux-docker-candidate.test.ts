import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, realpath, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { DockerSandboxExecutor } from '../src/execution/docker-sandbox-executor.js'
import { assertLocalDockerContext } from '../src/execution/linux-docker-candidate.js'
import { defaultDockerSandboxConfig } from '../src/execution/docker-command-builder.js'
import { createCommandExecutor } from '../src/execution/index.js'
import { createWorkspaceSnapshot } from '../src/execution/workspace-snapshot.js'
import type { DockerCliResult, DockerCliRunner } from '../src/execution/types.js'

const imageId = 'sha256:' + '1'.repeat(64), containerId = '2'.repeat(64)
const cliResult = (stdout = '', exitCode = 0): DockerCliResult => ({ stdout, stderr: '', exitCode,
  stdoutBytes: Buffer.byteLength(stdout), stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1 })

async function fixture(attack?: string, onStart?: () => void) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'causetrail-linux-docker-')))
  const source = path.join(root, 'input'), runtimeRoot = path.join(root, 'runtime'), outside = path.join(root, 'sentinel.txt')
  await mkdir(source); await mkdir(runtimeRoot)
  await writeFile(path.join(source, 'code.mjs'), 'console.log("candidate")\n')
  await writeFile(outside, 'unchanged')
  const config = { ...defaultDockerSandboxConfig(runtimeRoot), linuxProfile: {
    protocol: 'causetrail-linux-docker-candidate-v1' as const, imageId } }
  if (attack === 'fractional-resource') config.resources = { ...config.resources, cpus: '1.123456789',
    memory: '512M', memorySwap: '1g', pidsLimit: 128, nofile: '128:512' }
  const calls: string[][] = [], rawCalls: string[][] = [], abort = new AbortController()
  let started = false, guardCalls = 0, created: Record<string, unknown> | undefined
  let startedAt: string, running = attack === 'timeout' || attack === 'timeout-cleanup'
  const runner: DockerCliRunner = async (suppliedArgs, options) => {
    rawCalls.push(suppliedArgs)
    const args = suppliedArgs[0] === '--host' ? suppliedArgs.slice(2) : suppliedArgs
    calls.push(args)
    if (args[0] === 'context') return cliResult(JSON.stringify(attack === 'remote-context' ? 'tcp://remote.invalid:2375' : 'unix:///var/run/docker.sock'))
    if (args[0] === 'version') return cliResult(JSON.stringify({ Os: attack === 'windows-engine' ? 'windows' : 'linux' }))
    if (args[0] === 'info') return cliResult(JSON.stringify(attack === 'seccomp-disabled' ? ['name=apparmor']
      : attack === 'seccomp-custom' ? ['name=seccomp,profile=/unreviewed.json']
        : attack === 'seccomp-default' ? ['name=seccomp,profile=default'] : ['name=seccomp,profile=builtin']))
    if (args[0] === 'image') return cliResult(JSON.stringify([{ Id: imageId, Os: 'linux',
      Config: { Volumes: attack === 'image-volume' ? { '/data': {} } : null,
        Env: attack === 'image-env' ? ['NODE_OPTIONS=--eval=untrusted']
          : attack === 'image-version-env' ? ['NODE_VERSION=24.1.0\n', 'YARN_VERSION=1.22.22']
            : attack === 'image-version-duplicate' ? ['NODE_VERSION=24.1.0', 'NODE_VERSION=24.2.0']
              : ['PATH=/usr/bin', 'NODE_VERSION=24.1.0', 'YARN_VERSION=1.22.22'] } }]))
    if (args[0] === 'create') {
      if (attack === 'create-failure') return cliResult('', 125)
      const value = (flag: string) => args[args.indexOf(flag) + 1]
      const mounts = args.flatMap((value, index) => value === '--mount' ? [args[index + 1]!] : [])
        .map(value => Object.fromEntries(value.split(',').map(part => part.includes('=') ? part.split('=') : [part, true])))
        .map(value => ({ Type: value.type, Source: value.src, Destination: value.dst, RW: value.readonly === 'false' }))
      if (attack === 'mount') mounts[0]!.Destination = '/host'
      const imageIndex = args.indexOf(imageId)
      created = { Id: containerId, Image: imageId, Config: { User: value('--user'), WorkingDir: value('--workdir'),
        Entrypoint: [value('--entrypoint')], Cmd: args.slice(imageIndex + 1), Healthcheck: { Test: ['NONE'] },
        Env: [...args.flatMap((item, index) => item === '--env' ? [args[index + 1]!] : []),
          ...(attack === 'created-env' ? ['LD_PRELOAD=/candidate.so'] : [])] },
      HostConfig: { ReadonlyRootfs: true, Privileged: false, NetworkMode: 'none', IpcMode: 'none', PidMode: '', UTSMode: '', UsernsMode: '', CgroupnsMode: 'private',
        NanoCpus: 1e9, Memory: 256 * 1024 ** 2, MemorySwap: 256 * 1024 ** 2, PidsLimit: 64,
        Ulimits: [{ Name: 'nofile', Soft: 256, Hard: 256 }], Runtime: 'runc', OomKillDisable: false,
        AutoRemove: false, PublishAllPorts: false,
        MaskedPaths: ['/proc/acpi', '/proc/kcore', '/proc/keys', '/proc/latency_stats', '/proc/timer_list', '/proc/scsi', '/sys/firmware'],
        ReadonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
        CapDrop: ['ALL'], CapAdd: null, Tmpfs: null, SecurityOpt: ['no-new-privileges'] }, Mounts: mounts,
      State: { Status: 'created', Running: false, ExitCode: 0 } }
      const changes: Record<string, Record<string, unknown>> = {
        'fractional-resource': { NanoCpus: 1123456789, Memory: 512 * 1024 ** 2, MemorySwap: 1024 ** 3,
          PidsLimit: 128, Ulimits: [{ Name: 'nofile', Soft: 128, Hard: 512 }] },
        'cpu-readback': { NanoCpus: 0 }, 'memory-readback': { Memory: 0 }, 'swap-readback': { MemorySwap: -1 },
        'pids-readback': { PidsLimit: -1 }, 'nofile-readback': { Ulimits: [{ Name: 'nofile', Soft: 256, Hard: 65536 }] },
        'device-readback': { Devices: [{ PathOnHost: '/dev/sda' }] }, 'device-request-readback': { DeviceRequests: [{ Count: -1 }] },
        'device-rule-readback': { DeviceCgroupRules: ['a *:* rwm'] }, 'extra-bind-readback': { Binds: ['/host:/host'] },
        'host-pid-readback': { PidMode: 'host' }, 'host-uts-readback': { UTSMode: 'host' }, 'host-userns-readback': { UsernsMode: 'host' },
        'host-cgroup-readback': { CgroupnsMode: 'host' }, 'sysctl-readback': { Sysctls: { 'kernel.domainname': 'changed' } },
        'runtime-readback': { Runtime: 'unreviewed' }, 'port-readback': { PortBindings: { '80/tcp': [{ HostPort: '80' }] } },
        'seccomp-unconfined': { SecurityOpt: ['no-new-privileges', 'seccomp=unconfined'] },
        'proc-mask-readback': { MaskedPaths: [] }, 'proc-readonly-readback': { ReadonlyPaths: [] },
      }
      Object.assign(created.HostConfig as Record<string, unknown>, changes[attack ?? ''] ?? {})
      return cliResult(containerId + '\n')
    }
    if (args[0] === 'container' && args[1] === 'inspect') {
      return cliResult(JSON.stringify([{ ...created, State: { Status: started ? running ? 'running' : 'exited' : 'created',
        Running: started && running, StartedAt: attack === 'bad-start-time' ? '0001-01-01T00:00:00Z' : startedAt,
        FinishedAt: new Date().toISOString(), ExitCode: attack === 'nonzero' ? 9 : 0 } }]))
    }
    if (args[0] === 'start') { started = true; startedAt = new Date().toISOString(); onStart?.(); return cliResult(containerId) }
    if (args[0] === 'wait') {
      if (attack === 'cancel') abort.abort()
      if (running) {
        assert.ok(options.timeoutMs > 0 && options.timeoutMs <= (request.timeoutMs ?? config.defaultTimeoutMs))
        return { ...cliResult('', 124), timedOut: true }
      }
      return cliResult(attack === 'nonzero' ? '9' : '0')
    }
    if (args[0] === 'kill' && running) { running = false; return cliResult(containerId) }
    if (args[0] === 'logs') return { ...cliResult('candidate output'), stdoutTruncated: attack === 'output-limit' }
    if (args[0] === 'rm') return cliResult('', attack === 'remove-failure' || attack === 'timeout-cleanup' ? 1 : 0)
    if (args[0] === 'container' && args[1] === 'ls') return cliResult(attack === 'remaining' ? containerId : '')
    throw new Error('UNEXPECTED_DOCKER_PROTOCOL')
  }
  const executor = new DockerSandboxExecutor(config, runner)
  const request = { taskId: 'task-a', runId: 'run-a', command: 'node', args: ['-e', 'console.log("a b; $HOME")'],
    workingDirectory: source, timeoutMs: 5000, signal: abort.signal, environment: { HOME: '/outside', TOKEN: 'not-forwarded', MINICODE_CODING_FILES: '{"code":"fixed snapshot bytes"}' },
    beforeDispatch() { guardCalls++; if (attack === 'guard') throw new Error('CONTROL_REVOKED') } }
  return { root, outside, source, runtimeRoot, config, executor, runner, request, calls, rawCalls, abort,
    started: () => started, guardCalls: () => guardCalls }
}

it('Linux bind mount syntax uses explicit readonly booleans accepted by Docker CLI', async () => {
  const app = await fixture()
  // The syntax regression needs no copied input files or file mode changes.
  await unlink(path.join(app.source, 'code.mjs'))
  const result = await app.executor.execute(app.request)
  assert.equal(result.exitCode, 0)
  const create = app.calls.find(args => args[0] === 'create')!
  const mounts = create.flatMap((value, index) => value === '--mount' ? [create[index + 1]!] : [])
  assert.equal(mounts.length, 5)
  assert.equal(mounts.filter(value => value.endsWith('readonly=false')).length, 1)
  assert.equal(mounts.filter(value => value.endsWith('readonly=true')).length, 4)
  assert.equal(mounts.some(value => value.endsWith(',rw')), false)
})

it('Linux candidate preparation preserves argv, copies bytes and binds protocol evidence without claiming S1', async () => {
  const app = await fixture(), result = await app.executor.execute(app.request)
  assert.equal(result.exitCode, 0); assert.equal(result.errorCode, undefined)
  assert.equal(result.cleanupStatus, 'success')
  assert.equal(result.sandbox?.proof, 'OFFLINE_DOCKER_PROTOCOL')
  assert.equal(result.sandbox?.formalAcceptance, 'NOT_VERIFIED')
  assert.match(result.sandbox?.configurationDigest ?? '', /^[a-f0-9]{64}$/)
  assert.equal(result.sandbox?.taskId, 'task-a'); assert.equal(result.sandbox?.runId, 'run-a')
  assert.equal(app.guardCalls(), 1)
  assert.equal(await readFile(app.outside, 'utf8'), 'unchanged')
  assert.equal(await readFile(path.join(result.workspacePath!, 'code.mjs'), 'utf8'), 'console.log("candidate")\n')
  const create = app.calls.find(args => args[0] === 'create')!
  assert.deepEqual(create.slice(create.indexOf(imageId) + 1), app.request.args)
  assert.equal(create.includes('--tmpfs'), false)
  assert.ok(create.includes('TMPDIR=/workspace/.causetrail-runtime/tmp'))
  assert.ok(create.includes('MINICODE_CODING_FILES={"code":"fixed snapshot bytes"}'))
  assert.ok(create.includes('NODE_VERSION=24.1.0')); assert.ok(create.includes('YARN_VERSION=1.22.22'))
  assert.equal(create.some(value => value.includes('/outside') || value.includes('not-forwarded')), false)
  assert.ok(create.some(value => value.endsWith('dst=/dev/shm,readonly=true')))
  assert.ok(create.some(value => value.endsWith('dst=/workspace,readonly=false')))
  assert.equal(create.some(value => value.endsWith(',rw')), false)
  assert.deepEqual(app.calls.slice(-2).map(args => args.slice(0, 2)), [['rm', '--force'], ['container', 'ls']])
  assert.deepEqual(app.rawCalls[0]!.slice(0, 2), ['context', 'inspect'])
  for (const call of app.rawCalls.slice(1)) assert.deepEqual(call.slice(0, 2), ['--host', 'unix:///var/run/docker.sock'])
})

for (const attack of ['windows-engine', 'image-volume', 'image-env', 'created-env', 'create-failure', 'mount', 'guard', 'timeout', 'cancel',
  'nonzero', 'output-limit', 'remove-failure', 'remaining', 'timeout-cleanup']) {
  it(`candidate Docker protocol fails closed for ${attack}; no host fallback`, async () => {
    const app = await fixture(attack), result = await app.executor.execute(app.request)
    assert.ok(result.errorCode)
    assert.equal(await readFile(app.outside, 'utf8'), 'unchanged')
    if (['windows-engine', 'image-volume', 'image-env', 'created-env', 'create-failure', 'mount', 'guard'].includes(attack)) assert.equal(app.started(), false)
    if (attack === 'remove-failure' || attack === 'remaining') assert.equal(result.cleanupStatus, 'failed')
    if (attack === 'timeout') assert.equal(result.timedOut, true)
    if (attack === 'nonzero') assert.equal(result.exitCode, 9)
    if (attack === 'timeout-cleanup') {
      assert.equal(result.errorCode, 'CLEANUP_FAILED')
      assert.equal(result.sandbox?.failure?.primaryErrorCode, 'COMMAND_TIMEOUT')
      assert.equal(result.sandbox?.failure?.cleanupErrorCode, 'CLEANUP_FAILED')
      assert.equal(result.timedOut, true)
    }
  })
}

it('pre-cancelled request performs no Docker dispatch', async () => {
  const app = await fixture(); app.abort.abort()
  const result = await app.executor.execute(app.request)
  assert.ok(result.errorCode); assert.equal(app.calls.length, 0)
})

it('uses daemon start and finish evidence to reject an overrun with the exit and logs preserved', async test => {
  const now = Date.now()
  test.mock.timers.enable({ apis: ['Date'], now })
  const app = await fixture(undefined, () => test.mock.timers.setTime(now + 5001))
  const result = await app.executor.execute(app.request)
  assert.equal(result.errorCode, 'COMMAND_TIMEOUT')
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'candidate output')
  assert.equal(result.cleanupStatus, 'success')
})

it('fails closed and cleans up if the daemon cannot confirm command start', async () => {
  const app = await fixture('bad-start-time')
  const result = await app.executor.execute(app.request)
  assert.equal(result.sandbox?.failure?.stage, 'START_READBACK')
  assert.equal(result.exitCode, null)
  assert.equal(result.cleanupStatus, 'success')
  assert.equal(app.calls.some(args => args[0] === 'wait'), false)
})

it('hardlink input is rejected before container creation and cannot alias the external sentinel', async () => {
  const app = await fixture()
  await link(app.outside, path.join(app.source, 'linked.mjs'))
  const result = await app.executor.execute(app.request)
  assert.equal(result.errorCode, 'SECURITY_POLICY_DENIED'); assert.equal(app.started(), false)
  assert.equal(await readFile(app.outside, 'utf8'), 'unchanged')
})

it('directory reparse/symlink input is rejected before container creation', async test => {
  const app = await fixture()
  try { await symlink(app.runtimeRoot, path.join(app.source, 'alias'), process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { test.skip('OS link privilege unavailable'); return }; throw error }
  const result = await app.executor.execute(app.request)
  assert.equal(result.errorCode, 'SECURITY_POLICY_DENIED'); assert.equal(app.started(), false)
})

it('strict S1 cannot be enabled by supplying the candidate profile or an injected Docker runner', async () => {
  const app = await fixture()
  assert.throws(() => createCommandExecutor({ name: 'docker', runtimeRoot: app.runtimeRoot,
    linuxProfile: { protocol: 'causetrail-linux-docker-candidate-v1', imageId }, requireStrictWorkspaceWrite: true }), /STRICT_S1_UNAVAILABLE/)
  assert.throws(() => createCommandExecutor({ name: 'host', linuxProfile: {
    protocol: 'causetrail-linux-docker-candidate-v1', imageId } }), /REQUIRES_DOCKER_BACKEND/)
})

it('exclusive candidate snapshot never deletes or reuses an existing Run root', async () => {
  const app = await fixture(), options = { sourceDirectory: app.source, runtimeRoot: app.runtimeRoot,
    runId: 'occupied', maxBytes: 4096, maxFiles: 10, rejectLinks: true, exclusive: true }
  const original = await createWorkspaceSnapshot(options)
  await writeFile(path.join(original.runRoot, 'preserve.txt'), 'old evidence')
  await assert.rejects(createWorkspaceSnapshot(options), /EEXIST/)
  assert.equal(await readFile(path.join(original.runRoot, 'preserve.txt'), 'utf8'), 'old evidence')
})

it('local endpoint checks reject remote protocols, unsafe socket syntax and CLI overrides', () => {
  for (const endpoint of ['unix:///var/run/docker.sock', 'unix:///run/user/1000/docker.sock']) assert.doesNotThrow(() => assertLocalDockerContext(endpoint, {}))
  for (const endpoint of ['tcp://127.0.0.1:2375', 'ssh://localhost', 'npipe:////./pipe/docker_engine', 'unix://relative.sock',
    'unix:///tmp/../docker.sock', 'unix:///tmp/docker.sock\n', 'unix:///tmp/a,b.sock', 'unix:///tmp/docker.sock?query']) {
    assert.throws(() => assertLocalDockerContext(endpoint, {}), /Local Unix Docker socket required/)
  }
  for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) {
    assert.throws(() => assertLocalDockerContext('unix:///var/run/docker.sock', { [key]: 'unreviewed' }), /Docker endpoint overrides rejected/)
  }
})

for (const mode of ['fractional-resource', 'seccomp-default']) it(`valid ${mode} readback remains supported`, async () => {
  const app = await fixture(mode), result = await app.executor.execute(app.request)
  assert.equal(result.errorCode, undefined)
  assert.equal(result.exitCode, 0)
  assert.equal(result.sandbox?.formalAcceptance, 'NOT_VERIFIED')
})

for (const attack of ['remote-context', 'seccomp-disabled', 'seccomp-custom', 'image-version-env', 'image-version-duplicate',
  'cpu-readback', 'memory-readback', 'swap-readback', 'pids-readback', 'nofile-readback', 'device-readback', 'device-request-readback',
  'device-rule-readback', 'extra-bind-readback', 'host-pid-readback', 'host-uts-readback', 'host-userns-readback', 'host-cgroup-readback',
  'sysctl-readback', 'runtime-readback', 'port-readback', 'seccomp-unconfined', 'proc-mask-readback', 'proc-readonly-readback']) {
  it(`created profile rejects ${attack} before candidate start`, async () => {
    const app = await fixture(attack), result = await app.executor.execute(app.request)
    assert.ok(result.errorCode)
    assert.equal(app.started(), false)
    assert.equal(app.guardCalls(), 0)
    assert.equal(await readFile(app.outside, 'utf8'), 'unchanged')
    if (attack === 'remote-context') assert.equal(app.calls.length, 1)
  })
}

for (const [key, value] of [['cpus', 'NaN'], ['cpus', '65'], ['cpus', '1\n'], ['memory', '3m'], ['memory', '65g'],
  ['memorySwap', '-1'], ['memorySwap', '128m'], ['pidsLimit', 0], ['pidsLimit', 4097], ['nofile', '1000:256'], ['nofile', '256:65537']] as const) {
  it(`resource validation rejects ${key}=${String(value)} before any Docker call`, async () => {
    const app = await fixture()
    const config = { ...app.config, resources: { ...app.config.resources, [key]: value } }
    const result = await new DockerSandboxExecutor(config, app.runner).execute(app.request)
    assert.equal(result.errorCode, 'SECURITY_POLICY_DENIED')
    assert.equal(app.calls.length, 0)
  })
}

it('mount sources containing Docker field delimiters are rejected before any Docker call', async () => {
  const app = await fixture()
  const result = await new DockerSandboxExecutor({ ...app.config, runtimeRoot: path.join(app.runtimeRoot, 'unsafe,source') }, app.runner).execute(app.request)
  assert.equal(result.errorCode, 'SECURITY_POLICY_DENIED')
  assert.equal(app.calls.length, 0)
})

it('command control characters are rejected before any Docker call', async () => {
  const app = await fixture()
  const result = await app.executor.execute({ ...app.request, command: 'node\n' })
  assert.equal(result.errorCode, 'SECURITY_POLICY_DENIED')
  assert.equal(app.calls.length, 0)
})
