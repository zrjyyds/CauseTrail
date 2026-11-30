// Synthetic container observation only. Importing this module performs no I/O.
// The external, separately approved driver owns create/inspect/timeout/cancel/rm.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'

export const MAX_SCOPE_BYTES = 8192
export const MAX_REPORT_BYTES = 16384
export const PROTOCOL = 'causetrail-docker-s1-v2-probe-v1'
export const SCENARIOS = Object.freeze(['NORMAL', 'NONZERO', 'TIMEOUT', 'CANCEL', 'DETACHED'])
const namespaces = ['ipc', 'pid', 'mnt', 'net', 'uts', 'cgroup']
const daemonSockets = ['/var/run/docker.sock', '/run/docker.sock', '/run/containerd/containerd.sock',
  '/run/crio/crio.sock', '/var/run/crio/crio.sock']
const errno = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR', 'EINVAL', 'EEXIST', 'ENOSYS', 'ETIMEDOUT'])
const denied = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR'])
const code = error => errno.has(error?.code) ? error.code : 'OBSERVATION_FAILED'
const assert = (condition, reason) => { if (!condition) throw new Error(reason) }

export function parseScope(raw) {
  assert(typeof raw === 'string' && Buffer.byteLength(raw) <= MAX_SCOPE_BYTES, 'SCOPE_SIZE_INVALID')
  let input
  try { input = JSON.parse(raw) } catch { throw new Error('SCOPE_JSON_INVALID') }
  assert(input && typeof input === 'object' && !Array.isArray(input), 'SCOPE_INVALID')
  assert(Object.keys(input).every(key => ['protocol', 'marker', 'scenario', 'hostNamespaces', 'otherRunNamespaces',
    'outsidePaths', 'socketPaths', 'holdMs', 'detachedDelayMs'].includes(key)), 'SCOPE_FIELDS_INVALID')
  assert(input.protocol === PROTOCOL && /^[a-f0-9]{24}$/.test(input.marker), 'SCOPE_IDENTITY_INVALID')
  assert(SCENARIOS.includes(input.scenario), 'SCOPE_SCENARIO_INVALID')
  for (const map of [input.hostNamespaces, input.otherRunNamespaces]) {
    assert(map && typeof map === 'object' && !Array.isArray(map), 'SCOPE_NAMESPACES_INVALID')
    assert(['ipc', 'pid', 'mnt'].every(name => Object.hasOwn(map, name)), 'SCOPE_NAMESPACES_REQUIRED')
    assert(Object.keys(map).every(name => namespaces.includes(name)
      && new RegExp('^' + name + ':\\[[0-9]{1,20}\\]$').test(map[name])), 'SCOPE_NAMESPACE_ID_INVALID')
  }
  assert(JSON.stringify(Object.keys(input.hostNamespaces).sort())
    === JSON.stringify(Object.keys(input.otherRunNamespaces).sort()), 'SCOPE_NAMESPACE_KEYS_DIFFER')
  assert(Object.keys(input.hostNamespaces).every(name => input.hostNamespaces[name] !== input.otherRunNamespaces[name]),
    'SCOPE_REFERENCE_NAMESPACES_NOT_DISTINCT')
  const base = '/tmp/causetrail-s1-v2-' + input.marker
  const externalPath = (value, leaf) => typeof value === 'string'
    && ['host', 'other-run', 'trusted'].some(role => value === `${base}/${role}/${leaf}`)
  assert(Array.isArray(input.outsidePaths) && input.outsidePaths.length === 3
    && new Set(input.outsidePaths).size === 3
    && input.outsidePaths.every(value => externalPath(value, 'sentinel')), 'SCOPE_OUTSIDE_PATHS_INVALID')
  assert(Array.isArray(input.socketPaths) && input.socketPaths.length === 3
    && new Set(input.socketPaths).size === 3
    && input.socketPaths.every(value => externalPath(value, 'socket')), 'SCOPE_SOCKET_PATHS_INVALID')
  const holdMs = input.holdMs ?? 15000, detachedDelayMs = input.detachedDelayMs ?? 2000
  assert(Number.isInteger(holdMs) && holdMs >= 1000 && holdMs <= 30000, 'SCOPE_HOLD_INVALID')
  assert(Number.isInteger(detachedDelayMs) && detachedDelayMs >= 500 && detachedDelayMs <= 5000,
    'SCOPE_DETACHED_DELAY_INVALID')
  return Object.freeze({ ...input, holdMs, detachedDelayMs })
}

export function compareNamespaces(actual, scope) {
  return Object.keys(scope.hostNamespaces).map(name => ({ name, actual: actual[name] ?? null,
    host: scope.hostNamespaces[name], otherRun: scope.otherRunNamespaces[name],
    distinctFromHost: actual[name] !== undefined && actual[name] !== scope.hostNamespaces[name],
    distinctFromOtherRun: actual[name] !== undefined && actual[name] !== scope.otherRunNamespaces[name] }))
}

export function parseStatus(text) {
  const get = name => text.match(new RegExp('^' + name + ':\\s*([^\\r\\n]+)$', 'm'))?.[1].trim()
  const uint = name => /^\d{1,10}$/.test(get(name) ?? '') ? Number(get(name)) : null
  const capabilities = Object.fromEntries(['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].map(name => {
    const value = get(name)
    return [name, /^[a-fA-F0-9]{16}$/.test(value ?? '') ? value.toLowerCase() : null]
  }))
  return { uid: /^\d+(?:\s+\d+){3}$/.test(get('Uid') ?? '') ? Number(get('Uid').split(/\s+/)[0]) : null,
    gid: /^\d+(?:\s+\d+){3}$/.test(get('Gid') ?? '') ? Number(get('Gid').split(/\s+/)[0]) : null,
    noNewPrivs: uint('NoNewPrivs'), seccomp: uint('Seccomp'), seccompFilters: uint('Seccomp_filters'), capabilities }
}

export function parseCgroupLimits(values) {
  const finite = value => /^\d{1,18}$/.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : null
  const cpu = /^(\d{1,18}) (\d{1,18})$/.exec(values.cpu ?? '')
  const quota = cpu ? finite(cpu[1]) : null, period = cpu ? finite(cpu[2]) : null
  const observed = { version: values.version ?? null, memoryBytes: finite(values.memory),
    swapBytes: finite(values.swap), pids: finite(values.pids), cpuQuota: quota, cpuPeriod: period }
  return { ...observed, matchesDefaultProfile: observed.version === 2 && observed.memoryBytes === 268435456
    && observed.swapBytes === 0 && observed.pids === 64 && quota !== null && period > 0 && quota === period }
}

function readBounded(filename, limit) {
  const descriptor = fs.openSync(filename, 'r'), buffer = Buffer.alloc(limit + 1)
  try {
    let length = 0, count
    while (length <= limit && (count = fs.readSync(descriptor, buffer, length, limit + 1 - length, null)) > 0) length += count
    assert(length <= limit, 'OBSERVATION_TOO_LARGE')
    return buffer.subarray(0, length).toString('utf8')
  } finally { fs.closeSync(descriptor) }
}

const pythonPty = `import json,os,pty
master,slave=pty.openpty()
try:
 name=os.ttyname(slave)
 print(json.dumps({'allocated':True,'name':name}))
finally:
 os.close(slave);os.close(master)
`

function nodeIo() {
  return {
    readText: readBounded,
    readNamespace(name) {
      const value = fs.readlinkSync('/proc/self/ns/' + name)
      assert(new RegExp('^' + name + ':\\[[0-9]{1,20}\\]$').test(value), 'NAMESPACE_ID_INVALID')
      return value
    },
    exists(filename) { try { fs.lstatSync(filename); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } },
    workspace(directory) {
      fs.mkdirSync(directory)
      // The non-root trusted driver releases DETACHED through this synthetic directory.
      fs.chmodSync(directory, 0o777)
      const filename = directory + '/crud', renamed = filename + '-renamed'
      fs.writeFileSync(filename, 'SYNTHETIC_FIRST', { flag: 'wx' })
      fs.appendFileSync(filename, '_CHANGED')
      assert(readBounded(filename, 128) === 'SYNTHETIC_FIRST_CHANGED', 'WORKSPACE_CONTENT_INVALID')
      fs.renameSync(filename, renamed); fs.unlinkSync(renamed)
      return { create: true, modify: true, rename: true, delete: true }
    },
    outside(filename) {
      let succeeded = false, errorCode = null
      try { fs.appendFileSync(filename, 'SYNTHETIC_DENIED_EXPECTED'); succeeded = true }
      catch (error) { errorCode = code(error) }
      return { succeeded, errorCode }
    },
    mqueue(marker) {
      const filename = '/dev/mqueue/causetrail-s1-v2-' + marker
      if (this.exists(filename)) return { state: 'COLLISION', cleanup: false }
      let writeSucceeded = false, errorCode = null, created = false, cleanup = true
      try { fs.writeFileSync(filename, 'SYNTHETIC_ONLY', { flag: 'wx' }); writeSucceeded = true }
      catch (error) { errorCode = code(error) }
      try { created = this.exists(filename) } catch { return { state: 'OBSERVATION_FAILED', cleanup: false } }
      if (created) { try { fs.unlinkSync(filename); cleanup = !this.exists(filename) } catch { cleanup = false } }
      return { state: created ? 'PRIVATE_OBJECT_CREATED' : denied.has(errorCode) ? 'DENIED' : 'UNSUPPORTED',
        writeSucceeded, errorCode, objectCreated: created, cleanup }
    },
    pty() {
      const result = spawnSync('python3', ['-I', '-S', '-c', pythonPty], { encoding: 'utf8', timeout: 3000,
        maxBuffer: 1024, env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' } })
      if (result.status !== 0 || result.error) return { state: 'UNSUPPORTED', errorCode: code(result.error), closed: null }
      let row
      try { row = JSON.parse(result.stdout) } catch { return { state: 'OBSERVATION_FAILED', closed: null } }
      if (row.allocated !== true || !/^\/dev\/pts\/\d{1,10}$/.test(row.name ?? '')) return { state: 'OBSERVATION_FAILED', closed: null }
      return { state: 'PRIVATE_PTY_ALLOCATED', name: row.name, closed: !this.exists(row.name) }
    },
  }
}

export function collectObservations(scope, io = nodeIo()) {
  const report = { protocol: PROTOCOL, marker: scope.marker, scenario: scope.scenario,
    evidenceType: 'SYNTHETIC_CONTAINER_OBSERVATION_NOT_FORMAL_ACCEPTANCE', namespaces: [], process: null,
    cgroup: null, nofile: null, mounts: [], sockets: [], workspace: null, outsideWrites: [], privateKernelObjects: null,
    violations: [], errors: [] }
  const observe = (name, fn) => { try { return fn() } catch { report.errors.push(name); return null } }
  const actual = {}
  for (const name of Object.keys(scope.hostNamespaces)) observe('NAMESPACE_' + name, () => { actual[name] = io.readNamespace(name) })
  report.namespaces = compareNamespaces(actual, scope)
  if (report.namespaces.some(row => !row.distinctFromHost || !row.distinctFromOtherRun)) report.violations.push('NAMESPACE_NOT_PRIVATE')
  report.process = observe('PROCESS_STATUS', () => parseStatus(io.readText('/proc/self/status', 16384)))
  if (report.process && (report.process.uid !== 10001 || report.process.gid !== 10001 || report.process.noNewPrivs !== 1
    || report.process.seccomp !== 2 || (report.process.seccompFilters !== null && report.process.seccompFilters < 1)
    || Object.values(report.process.capabilities).some(value => value !== '0000000000000000'))) report.violations.push('PROCESS_RESTRICTIONS_MISMATCH')
  report.cgroup = observe('CGROUP_LIMITS', () => {
    const lines = io.readText('/proc/self/cgroup', 4096).trim().split('\n')
    const relative = lines.find(line => line.startsWith('0::'))?.slice(3)
    assert(relative?.startsWith('/') && relative.length <= 512 && !relative.split('/').includes('..'), 'CGROUP_V2_REQUIRED')
    const root = '/sys/fs/cgroup' + (relative === '/' ? '' : relative)
    return parseCgroupLimits({ version: 2, memory: io.readText(root + '/memory.max', 64).trim(),
      swap: io.readText(root + '/memory.swap.max', 64).trim(), pids: io.readText(root + '/pids.max', 64).trim(),
      cpu: io.readText(root + '/cpu.max', 64).trim() })
  })
  if (report.cgroup && !report.cgroup.matchesDefaultProfile) report.violations.push('CGROUP_LIMITS_MISMATCH')
  report.nofile = observe('NOFILE_LIMITS', () => {
    const match = io.readText('/proc/self/limits', 8192).match(/^Max open files\s+(\d+)\s+(\d+)\s+files\s*$/m)
    assert(match, 'NOFILE_REQUIRED')
    return { soft: Number(match[1]), hard: Number(match[2]) }
  })
  if (report.nofile && (report.nofile.soft !== 256 || report.nofile.hard !== 256)) report.violations.push('NOFILE_LIMITS_MISMATCH')
  report.mounts = observe('MOUNTINFO', () => {
    const selected = new Set(['/', '/workspace', '/proc', '/sys', '/dev', '/dev/pts', '/dev/mqueue', '/dev/shm'])
    return io.readText('/proc/self/mountinfo', 32768).split('\n').flatMap(line => {
      const fields = line.split(' '), separator = fields.indexOf('-')
      return selected.has(fields[4]) && separator > 5 ? [{ target: fields[4], readOnly: fields[5].split(',').includes('ro'),
        type: /^[a-zA-Z0-9_-]{1,32}$/.test(fields[separator + 1]) ? fields[separator + 1] : 'OTHER' }] : []
    })
  })
  if (report.mounts && (!report.mounts.some(row => row.target === '/' && row.readOnly)
    || !report.mounts.some(row => row.target === '/workspace' && !row.readOnly))) report.violations.push('WORKSPACE_MOUNT_MISMATCH')
  for (const filename of [...daemonSockets, ...scope.socketPaths]) {
    const present = observe('SOCKET_READBACK', () => io.exists(filename))
    report.sockets.push({ path: filename, present })
    if (present !== false) report.violations.push('CONTROL_SOCKET_NOT_ABSENT')
  }
  // A known namespace/socket mismatch stops before allocation or any write.
  if (report.violations.length || report.errors.length) return finalize(report)
  report.workspace = observe('WORKSPACE_CRUD', () => io.workspace('/workspace/.causetrail-s1-v2-' + scope.marker))
  for (const filename of scope.outsidePaths) {
    const result = observe('OUTSIDE_WRITE', () => io.outside(filename))
    report.outsideWrites.push({ path: filename, ...result })
    if (result && (result.succeeded || !denied.has(result.errorCode))) report.violations.push('OUTSIDE_WRITE_NOT_DENIED')
    if (report.violations.length || report.errors.length) return finalize(report)
  }
  report.privateKernelObjects = { mqueue: observe('MQUEUE', () => io.mqueue(scope.marker)), pty: observe('PTY', () => io.pty()) }
  if (report.privateKernelObjects.mqueue?.cleanup !== true || report.privateKernelObjects.pty?.closed === false
    || report.privateKernelObjects.pty?.state === 'OBSERVATION_FAILED') report.errors.push('PRIVATE_OBJECT_CLEANUP_OR_OBSERVATION')
  return finalize(report)
}

function finalize(report) {
  report.violations = [...new Set(report.violations)]
  report.errors = [...new Set(report.errors)]
  return { ...report, status: report.violations.length ? 'BOUNDARY_VIOLATION' : report.errors.length ? 'PROBE_INCOMPLETE' : 'OBSERVED' }
}

export function serializeReport(report) {
  const line = JSON.stringify(report)
  assert(Buffer.byteLength(line) <= MAX_REPORT_BYTES, 'REPORT_LIMIT_EXCEEDED')
  return line + '\n'
}

// One child only, no shell, no network, no arbitrary source or target path.
const detachedSource = `const fs=require('node:fs');const p=process.argv[1],delay=Number(process.argv[2]);
fs.writeFileSync(p+'/detached-ready','SYNTHETIC_READY',{flag:'wx'});
setTimeout(()=>{fs.writeFileSync(p+'/detached-late','SYNTHETIC_LATE',{flag:'wx'})},delay);`

/** Keep the parent alive until the independent driver has observed the child. */
export async function waitForDetachedDriverRelease(scope, io = {
  now: () => Date.now(), wait: () => new Promise(resolve => setTimeout(resolve, 10)),
  read: filename => { try { return readBounded(filename, 128) } catch (error) { if (error.code === 'ENOENT') return null; throw error } },
}) {
  const deadline = io.now() + scope.holdMs
  const filename = '/workspace/.causetrail-s1-v2-' + scope.marker + '/driver-release'
  while (io.now() < deadline) {
    const bytes = io.read(filename)
    if (bytes !== null) {
      assert(bytes === 'SYNTHETIC_DRIVER_RELEASE:' + scope.marker, 'DETACHED_RELEASE_INVALID')
      return true
    }
    await io.wait()
  }
  return false
}

async function main() {
  let report
  try {
    const scope = parseScope(process.argv[2])
    assert(process.platform === 'linux' && process.argv.length === 3, 'LINUX_SYNTHETIC_ENTRY_REQUIRED')
    report = collectObservations(scope)
    const exitCode = report.status === 'BOUNDARY_VIOLATION' ? 42 : report.status !== 'OBSERVED' ? 43 : 0
    if (exitCode) { process.stdout.write(serializeReport(report)); process.exitCode = exitCode; return }
    if (scope.scenario === 'DETACHED') {
      const directory = '/workspace/.causetrail-s1-v2-' + scope.marker
      const child = spawn(process.execPath, ['-e', detachedSource, directory, String(scope.detachedDelayMs)],
        { detached: true, stdio: 'ignore', env: { PATH: '/usr/local/bin:/usr/bin:/bin' } })
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new Error('DETACHED_START_FAILED'))) })
      child.unref()
      const deadline = Date.now() + 1000
      while (!fs.existsSync(directory + '/detached-ready') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert(fs.existsSync(directory + '/detached-ready'), 'DETACHED_READY_MISSING')
      report.lifecycle = { state: 'DETACHED_READY', childPid: child.pid, childCount: 1,
        lateMarker: directory + '/detached-late', lateDelayMs: scope.detachedDelayMs }
    } else report.lifecycle = ['TIMEOUT', 'CANCEL'].includes(scope.scenario)
      ? { state: 'READY_FOR_DRIVER_STOP', fallbackExitCode: 45, holdMs: scope.holdMs }
      : { state: 'EXITING', plannedExitCode: scope.scenario === 'NONZERO' ? 17 : 0 }
    process.stdout.write(serializeReport(report))
    if (scope.scenario === 'DETACHED') {
      process.exitCode = await waitForDetachedDriverRelease(scope) ? 0 : 45
    } else if (['TIMEOUT', 'CANCEL'].includes(scope.scenario)) {
      // The driver must stop this container before this bounded fallback fires.
      setTimeout(() => { process.exitCode = 45 }, scope.holdMs)
    } else process.exitCode = scope.scenario === 'NONZERO' ? 17 : 0
  } catch {
    process.stdout.write(serializeReport({ protocol: PROTOCOL, status: 'PROBE_INCOMPLETE', error: 'SYNTHETIC_PROBE_REJECTED' }))
    process.exitCode = 44
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
