import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import { SandboxExecutionError } from './errors.js'
import { createWorkspaceSnapshot } from './workspace-snapshot.js'
import type { CommandExecutionRequest, CommandExecutionResult, DockerCliResult, DockerCliRunner, DockerSandboxConfig } from './types.js'

const protocol = 'causetrail-linux-docker-candidate-v1' as const
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const identifier = /^[A-Za-z0-9_-]{1,100}$/

function checked(result: DockerCliResult, operation: string): string {
  if (result.exitCode !== 0 || result.timedOut || result.signal || result.stdoutTruncated || result.stderrTruncated) {
    throw new SandboxExecutionError('CONTAINER_START_FAILED', 'Docker ' + operation + ' not confirmed')
  }
  return result.stdout
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DOCKER_READBACK_REJECTED')
  return value as Record<string, unknown>
}

function one(text: string): Record<string, unknown> {
  const values = JSON.parse(text)
  if (!Array.isArray(values) || values.length !== 1) throw new Error('DOCKER_READBACK_REJECTED')
  return object(values[0])
}

const nsPerMs = 1_000_000n
function dockerTimestamp(value: unknown): bigint {
  const parts = typeof value === 'string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value)
  if (!parts) throw new Error('DOCKER_EXECUTION_TIME_REJECTED')
  const second = Date.parse(parts[1] + 'Z')
  if (!Number.isSafeInteger(second) || second <= 0) throw new Error('DOCKER_EXECUTION_TIME_REJECTED')
  return BigInt(second) * nsPerMs + BigInt((parts[2] ?? '').padEnd(9, '0'))
}

function environmentEntries(value: unknown): Record<string, string> {
  if (value == null) return {}
  if (!Array.isArray(value) || value.length > 128) throw new Error('DOCKER_IMAGE_ENV_REJECTED')
  const entries: Record<string, string> = {}
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 4096 || item.includes('\0')) throw new Error('DOCKER_IMAGE_ENV_REJECTED')
    const split = item.indexOf('='), key = item.slice(0, split)
    if (split < 1 || !['PATH', 'LANG', 'LC_ALL', 'TERM', 'HOME', 'NODE_VERSION', 'YARN_VERSION'].includes(key) || key in entries
      || (['NODE_VERSION', 'YARN_VERSION'].includes(key) && (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(item.slice(split + 1))
        || /[^0-9.]/.test(item.slice(split + 1))))) {
      throw new Error('DOCKER_IMAGE_ENV_REJECTED')
    }
    entries[key] = item.slice(split + 1)
  }
  return entries
}

/** Check local CLI context metadata before dispatching any daemon operation. */
export function assertLocalDockerContext(endpoint: unknown, environment: NodeJS.ProcessEnv = process.env): void {
  if (['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'].some(key => environment[key])) {
    throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Docker endpoint overrides rejected')
  }
  if (typeof endpoint !== 'string' || !/^unix:\/\/\/[^\x00-\x20\x7f,?#]+$/.test(endpoint)
    || /[\x00-\x20\x7f]/.test(endpoint) || endpoint.includes('\\') || endpoint.split('/').some(part => part === '.' || part === '..')) {
    throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Local Unix Docker socket required')
  }
}

function resourceLimits(config: DockerSandboxConfig) {
  const bytes = (input: string): number => {
    const match = /^([1-9][0-9]{0,8})([kmg]?)$/i.exec(input)
    if (!match || /[^0-9kmg]/i.test(input)) throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Docker resource limits rejected')
    return Number(match[1]) * ({ '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[match[2]!.toLowerCase()]!)
  }
  const { cpus, memory, memorySwap, pidsLimit, nofile } = config.resources
  const cpuCount = Number(cpus), memoryBytes = bytes(memory), swapBytes = bytes(memorySwap)
  const [wholeCpu = '', fractionalCpu = ''] = cpus.split('.')
  const nanoCpus = Number(wholeCpu) * 1e9 + Number(fractionalCpu.padEnd(9, '0'))
  const files = /^([1-9][0-9]{0,5}):([1-9][0-9]{0,5})$/.exec(nofile)
  if (!/^(?:[1-9][0-9]{0,2}|0)(?:\.[0-9]{1,9})?$/.test(cpus) || /[^0-9.]/.test(cpus) || cpuCount <= 0 || cpuCount > 64
    || !Number.isSafeInteger(nanoCpus) || memoryBytes < 4 * 1024 ** 2 || memoryBytes > 64 * 1024 ** 3
    || swapBytes < memoryBytes || swapBytes > 128 * 1024 ** 3
    || !Number.isSafeInteger(pidsLimit) || pidsLimit < 1 || pidsLimit > 4096
    || !files || /[^0-9:]/.test(nofile) || Number(files[1]) > Number(files[2]) || Number(files[2]) > 65536) {
    throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Docker resource limits rejected')
  }
  return { nanoCpus, memory: memoryBytes, memorySwap: swapBytes,
    pidsLimit, nofileSoft: Number(files[1]), nofileHard: Number(files[2]) }
}

const empty = (value: unknown) => value == null || (Array.isArray(value) ? value.length === 0
  : typeof value === 'object' && Object.keys(value).length === 0)
const containsAll = (value: unknown, required: string[]) => Array.isArray(value) && required.every(item => value.includes(item))
const protectedMasks = ['/proc/acpi', '/proc/kcore', '/proc/keys', '/proc/latency_stats', '/proc/timer_list', '/proc/scsi', '/sys/firmware']
const protectedReadonly = ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger']

/** Preparation profile only. No JSON field or injected CLI runner establishes S1 acceptance. */
export async function executeLinuxDockerCandidate(configInput: DockerSandboxConfig, requestInput: CommandExecutionRequest,
  runner: DockerCliRunner, realCli: boolean): Promise<CommandExecutionResult> {
  const started = Date.now(), config = structuredClone(configInput)
  const request = { ...requestInput, args: [...requestInput.args], environment: { ...requestInput.environment } }
  const profile = config.linuxProfile!
  let snapshot: Awaited<ReturnType<typeof createWorkspaceSnapshot>> | undefined
  let containerId: string | undefined, containerName: string | undefined, failure: unknown
  let output: DockerCliResult | undefined, actualExit: number | undefined, configurationDigest = ''
  let stage = 'REQUEST', primaryErrorCode: string | undefined
  let commandTimedOut = false
  let cleanupStatus: CommandExecutionResult['cleanupStatus'] = 'not_required'
  const timeoutMs = request.timeoutMs ?? config.defaultTimeoutMs, maxOutputBytes = request.maxOutputBytes ?? config.defaultOutputBytes
  const base = { backend: 'docker' as const, stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0,
    stdoutTruncated: false, stderrTruncated: false, timedOut: false }
  const cancelled = () => request.signal?.throwIfAborted()
  let localEndpoint: string | undefined
  const daemonArgs = (args: string[]) => localEndpoint ? ['--host', localEndpoint, ...args] : args
  const cli = (args: string[], timeout = 5000, signal = request.signal) => runner(daemonArgs(args), { timeoutMs: timeout, maxOutputBytes, signal })
  try {
    if (profile.protocol !== protocol || !/^sha256:[a-f0-9]{64}$/.test(profile.imageId)
      || !identifier.test(request.taskId ?? '') || !identifier.test(request.runId ?? '')
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > config.maxTimeoutMs
      || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > config.maxOutputBytes
      || !/^[a-zA-Z0-9_./+-]+$/.test(request.command) || /[^a-zA-Z0-9_./+-]/.test(request.command) || request.command.startsWith('-')
      || request.args.some(value => value.includes('\0')) || !/^[1-9][0-9]*:[1-9][0-9]*$/.test(config.user)) {
      throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Linux Docker request or profile rejected')
    }
    if (realCli && process.platform !== 'linux') throw new SandboxExecutionError('SANDBOX_UNAVAILABLE', 'Local Linux Docker host required')
    const limits = resourceLimits(config)
    if (path.resolve(config.runtimeRoot).includes(',') || /[\x00-\x1f\x7f]/.test(config.runtimeRoot)) {
      throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Docker mount source syntax rejected')
    }
    cancelled()
    stage = 'CONTEXT_READBACK'
    // context inspect reads local metadata. Reject overrides first so no
    // version/info request can silently target an environment-selected daemon.
    if (realCli) assertLocalDockerContext('unix:///var/run/docker.sock')
    const endpoint = JSON.parse(checked(await cli(['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}']), 'context inspect'))
    assertLocalDockerContext(endpoint, realCli ? process.env : {})
    localEndpoint = endpoint
    stage = 'ENGINE_READBACK'
    const version = JSON.parse(checked(await cli(['version', '--format', '{{json .Server}}']), 'version'))
    if (object(version).Os !== 'linux') throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Linux Docker Engine required')
    const security = JSON.parse(checked(await cli(['info', '--format', '{{json .SecurityOptions}}']), 'security readback'))
    if (!Array.isArray(security) || !security.some(value => value === 'name=seccomp,profile=builtin' || value === 'name=seccomp,profile=default')) {
      throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Docker default seccomp required')
    }
    stage = 'IMAGE_READBACK'
    const image = one(checked(await cli(['image', 'inspect', profile.imageId]), 'image inspect'))
    const imageConfig = object(image.Config)
    const inheritedEnvironment = environmentEntries(imageConfig.Env)
    if (image.Id !== profile.imageId || image.Os !== 'linux'
      || (imageConfig.Volumes && Object.keys(object(imageConfig.Volumes)).length !== 0)) {
      throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Image identity, platform or declared volumes rejected')
    }
    const executionId = randomUUID().replaceAll('-', '')
    stage = 'WORKSPACE_COPY'
    snapshot = await createWorkspaceSnapshot({ sourceDirectory: request.workingDirectory, runtimeRoot: config.runtimeRoot,
      runId: `${request.runId!.slice(0, 60)}-${executionId}`, maxBytes: config.snapshotMaxBytes, maxFiles: config.snapshotMaxFiles,
      rejectLinks: true, exclusive: true })
    const privateRoot = path.join(snapshot.workspacePath, '.causetrail-runtime')
    await mkdir(privateRoot, { mode: 0o777 })
    await chmod(privateRoot, 0o777)
    for (const directory of ['tmp', 'home', 'cache', 'shm']) {
      const directoryPath = path.join(privateRoot, directory)
      await mkdir(directoryPath, { mode: 0o777 }); await chmod(directoryPath, 0o777)
    }
    for (const file of ['hosts', 'hostname', 'resolv.conf']) await writeFile(path.join(privateRoot, file), '', { flag: 'wx', mode: 0o444 })
    const environment: Record<string, string> = { ...inheritedEnvironment, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
      HOME: '/workspace/.causetrail-runtime/home', TMPDIR: '/workspace/.causetrail-runtime/tmp',
      TMP: '/workspace/.causetrail-runtime/tmp', TEMP: '/workspace/.causetrail-runtime/tmp',
      XDG_CACHE_HOME: '/workspace/.causetrail-runtime/cache', npm_config_cache: '/workspace/.causetrail-runtime/cache/npm',
      PYTHONDONTWRITEBYTECODE: '1', MINI_CODE_SANDBOX: '1' }
    for (const key of ['LANG', 'LC_ALL', 'TERM']) if (request.environment[key] !== undefined) {
      if (request.environment[key]!.includes('\0') || request.environment[key]!.length > 4096) throw new Error('DOCKER_REQUEST_ENV_REJECTED')
      environment[key] = request.environment[key]!
    }
    const codingFiles = request.environment.MINICODE_CODING_FILES
    if (codingFiles !== undefined) {
      if (codingFiles.includes('\0') || Buffer.byteLength(codingFiles) > 120000) throw new Error('DOCKER_CODING_INPUT_LIMIT')
      environment.MINICODE_CODING_FILES = codingFiles
    }
    const mounts = [
      { source: snapshot.workspacePath, destination: '/workspace', rw: true },
      ...['hosts', 'hostname', 'resolv.conf'].map(file => ({ source: path.join(privateRoot, file), destination: '/etc/' + file, rw: false })),
      { source: path.join(privateRoot, 'shm'), destination: '/dev/shm', rw: false },
    ]
    containerName = 'causetrail-' + executionId
    const args = ['create', '--pull', 'never', '--no-healthcheck', '--name', containerName, '--network', 'none', '--ipc', 'none',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', config.user, '--read-only', '--cgroupns', 'private',
      '--cpus', config.resources.cpus, '--memory', config.resources.memory, '--memory-swap', config.resources.memorySwap,
      '--pids-limit', String(config.resources.pidsLimit), '--ulimit', `nofile=${config.resources.nofile}`,
      '--workdir', '/workspace', '--entrypoint', request.command]
    for (const mount of mounts) args.push('--mount', `type=bind,src=${mount.source},dst=${mount.destination},readonly=${!mount.rw}`)
    for (const [key, value] of Object.entries(environment)) args.push('--env', `${key}=${value}`)
    args.push(profile.imageId, ...request.args)
    configurationDigest = hash({ protocol, taskId: request.taskId, runId: request.runId, imageId: profile.imageId,
      argv: [request.command, ...request.args], environment, mounts, user: config.user, resources: config.resources, timeoutMs, maxOutputBytes })
    cancelled()
    stage = 'CREATE'
    containerId = checked(await cli(args), 'create').trim()
    if (!/^[a-f0-9]{64}$/.test(containerId)) throw new Error('DOCKER_CONTAINER_ID_REJECTED')
    cleanupStatus = 'skipped'
    stage = 'CREATED_READBACK'
    const observed = one(checked(await cli(['container', 'inspect', containerId]), 'container inspect'))
    const host = object(observed.HostConfig), launch = object(observed.Config), state = object(observed.State)
    if (observed.Id !== containerId || observed.Image !== profile.imageId || state.Status !== 'created'
      || host.ReadonlyRootfs !== true || host.Privileged !== false || host.NetworkMode !== 'none'
      || host.IpcMode !== 'none' || host.PidMode || host.UTSMode || host.UsernsMode || host.CgroupnsMode !== 'private'
      || host.NanoCpus !== limits.nanoCpus || host.Memory !== limits.memory || host.MemorySwap !== limits.memorySwap
      || host.PidsLimit !== limits.pidsLimit || !Array.isArray(host.Ulimits) || host.Ulimits.length !== 1
      || object(host.Ulimits[0]).Name !== 'nofile' || object(host.Ulimits[0]).Soft !== limits.nofileSoft || object(host.Ulimits[0]).Hard !== limits.nofileHard
      || (host.Runtime !== '' && host.Runtime !== 'runc') || host.OomKillDisable === true || host.AutoRemove === true || host.PublishAllPorts === true
      || !['Devices', 'DeviceRequests', 'DeviceCgroupRules', 'Binds', 'VolumesFrom', 'Links', 'GroupAdd', 'ExtraHosts', 'Dns', 'DnsSearch', 'DnsOptions', 'Sysctls', 'PortBindings', 'StorageOpt'].every(key => empty(host[key]))
      || !containsAll(host.MaskedPaths, protectedMasks) || !containsAll(host.ReadonlyPaths, protectedReadonly)
      || launch.User !== config.user || launch.WorkingDir !== '/workspace'
      || JSON.stringify(object(launch.Healthcheck).Test) !== JSON.stringify(['NONE'])
      || !Array.isArray(launch.Env) || JSON.stringify([...launch.Env].sort()) !== JSON.stringify(Object.entries(environment).map(([key, value]) => key + '=' + value).sort())
      || JSON.stringify(launch.Entrypoint) !== JSON.stringify([request.command])
      || JSON.stringify(launch.Cmd ?? []) !== JSON.stringify(request.args)
      || JSON.stringify(host.CapDrop) !== JSON.stringify(['ALL'])
      || !empty(host.CapAdd) || !empty(host.Tmpfs)
      || !Array.isArray(host.SecurityOpt) || host.SecurityOpt.length !== 1
      || !host.SecurityOpt.every(value => value === 'no-new-privileges' || value === 'no-new-privileges=true')
      || !Array.isArray(observed.Mounts) || observed.Mounts.length !== mounts.length
      || !mounts.every(expected => (observed.Mounts as unknown[]).some(value => {
        const mount = object(value)
        return mount.Type === 'bind' && mount.Source === expected.source && mount.Destination === expected.destination && mount.RW === expected.rw
      }))) throw new SandboxExecutionError('SECURITY_POLICY_DENIED', 'Created container differs from fixed profile')
    cancelled()
    stage = 'BEFORE_START'
    // The last synchronous control check occurs immediately before the start dispatch.
    request.beforeDispatch?.()
    cancelled()
    stage = 'START'
    const startDispatchMs = Date.now()
    checked(await cli(['start', containerId]), 'start')
    stage = 'START_READBACK'
    const startReadback = one(checked(await cli(['container', 'inspect', containerId]), 'start inspect'))
    const startedState = object(startReadback.State)
    const startedNs = dockerTimestamp(startedState.StartedAt)
    const readbackNs = (BigInt(Date.now()) + 1n) * nsPerMs
    const running = startedState.Status === 'running' && startedState.Running === true
    if (startReadback.Id !== containerId || startReadback.Image !== profile.imageId
      || (!running && (startedState.Status !== 'exited' || startedState.Running !== false))
      || startedNs < BigInt(startDispatchMs) * nsPerMs || startedNs > readbackNs) {
      throw new Error('DOCKER_START_READBACK_REJECTED')
    }
    // The daemon, not command stdout, identifies the running interval. Keep
    // the remaining wait monotonic after translating the daemon timestamp.
    const limitNs = BigInt(timeoutMs) * nsPerMs
    const deadline = performance.now() + Number(startedNs + limitNs - readbackNs) / Number(nsPerMs)
    stage = 'WAIT'
    const remaining = Math.floor(deadline - performance.now())
    let waited = running && remaining <= 0 ? undefined : await cli(['wait', containerId], running ? remaining : 5000)
    cancelled()
    commandTimedOut = running && (!waited || waited.timedOut)
    if (commandTimedOut) {
      stage = 'TIMEOUT_STOP'
      // Let the daemon retain the real exit and logs until the normal cleanup.
      // A concurrent natural exit can make kill fail. Wait and inspect still
      // have to confirm the terminal state before any receipt can be accepted.
      await cli(['kill', '--signal', 'KILL', containerId])
      waited = await cli(['wait', containerId])
    }
    if (!waited) throw new SandboxExecutionError('COMMAND_TIMEOUT', 'Docker command timed out')
    const waitText = checked(waited, 'wait').trim()
    if (!/^\d{1,3}$/.test(waitText) || Number(waitText) > 255) throw new Error('DOCKER_EXIT_STATUS_REJECTED')
    actualExit = Number(waitText)
    stage = 'LOGS'
    output = await cli(['logs', containerId])
    checked(output, 'logs')
    stage = 'EXIT_READBACK'
    const exited = one(checked(await cli(['container', 'inspect', containerId]), 'exit inspect'))
    const terminal = object(exited.State), finishedNs = dockerTimestamp(terminal.FinishedAt)
    if (exited.Id !== containerId || exited.Image !== profile.imageId
      || terminal.Running !== false || terminal.ExitCode !== actualExit || terminal.Status !== 'exited'
      || dockerTimestamp(terminal.StartedAt) !== startedNs || finishedNs < startedNs) {
      throw new Error('DOCKER_EXIT_READBACK_REJECTED')
    }
    cancelled()
    if (commandTimedOut || finishedNs - startedNs > limitNs) {
      stage = 'WAIT'
      throw new SandboxExecutionError('COMMAND_TIMEOUT', 'Docker command timed out')
    }
  } catch (error) {
    failure = error
    primaryErrorCode = commandTimedOut ? 'COMMAND_TIMEOUT' : error instanceof SandboxExecutionError ? error.code
      : request.signal?.aborted ? 'COMMAND_CANCELLED' : stage === 'BEFORE_START' ? 'DISPATCH_GUARD_REJECTED' : 'CONTAINER_START_FAILED'
  }
  finally {
    if (containerName) {
      try {
        // Cleanup is independent of the cancelled execution signal.
        checked(await runner(daemonArgs(['rm', '--force', containerName]), { timeoutMs: 5000, maxOutputBytes }), 'remove')
        const remaining = checked(await runner(daemonArgs(['container', 'ls', '--all', '--filter', `name=^/${containerName}$`, '--format', '{{.ID}}']),
          { timeoutMs: 5000, maxOutputBytes }), 'cleanup readback').trim()
        cleanupStatus = remaining ? 'failed' : 'success'
      } catch { cleanupStatus = 'failed' }
    }
  }
  const failed = commandTimedOut ? 'COMMAND_TIMEOUT'
    : failure instanceof SandboxExecutionError ? failure.code : failure ? 'CONTAINER_START_FAILED' : undefined
  return { ...base, ...(output ? { stdout: output.stdout, stderr: output.stderr, stdoutBytes: output.stdoutBytes,
    stderrBytes: output.stderrBytes, stdoutTruncated: output.stdoutTruncated, stderrTruncated: output.stderrTruncated } : {}),
    exitCode: actualExit ?? null, timedOut: failed === 'COMMAND_TIMEOUT', durationMs: Date.now() - started,
    cleanupStatus, containerId, containerName, workspacePath: snapshot?.workspacePath,
    diagnostic: failure || cleanupStatus === 'failed' ? JSON.stringify({ stage, primaryErrorCode,
      ...(cleanupStatus === 'failed' ? { cleanupErrorCode: 'CLEANUP_FAILED' } : {}) }) : undefined,
    errorCode: cleanupStatus === 'failed' ? 'CLEANUP_FAILED' : failed ?? (actualExit === 0 ? undefined : 'COMMAND_FAILED'),
    sandbox: { profile: protocol, taskId: request.taskId ?? '', runId: request.runId ?? '', imageId: profile.imageId,
      configurationDigest, proof: realCli ? 'LINUX_DOCKER_RUNTIME_NOT_ACCEPTED' : 'OFFLINE_DOCKER_PROTOCOL', formalAcceptance: 'NOT_VERIFIED',
      ...(failure || cleanupStatus === 'failed' ? { failure: { stage, primaryErrorCode,
        ...(cleanupStatus === 'failed' ? { cleanupErrorCode: 'CLEANUP_FAILED' as const } : {}) } } : {}) } }
}
