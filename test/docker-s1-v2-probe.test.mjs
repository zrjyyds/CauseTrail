import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { randomBytes } from 'node:crypto'
import { collectObservations, compareNamespaces, MAX_REPORT_BYTES, parseCgroupLimits, parseScope,
  parseStatus, PROTOCOL, SCENARIOS, serializeReport, waitForDetachedDriverRelease } from './fixtures/docker-s1-v2-probe.mjs'

function scope(scenario = 'NORMAL') {
  const marker = randomBytes(12).toString('hex'), base = '/tmp/causetrail-s1-v2-' + marker
  return { protocol: PROTOCOL, marker, scenario, hostNamespaces: { ipc: 'ipc:[1]', pid: 'pid:[2]', mnt: 'mnt:[3]' },
    otherRunNamespaces: { ipc: 'ipc:[4]', pid: 'pid:[5]', mnt: 'mnt:[6]' },
    outsidePaths: ['host', 'other-run', 'trusted'].map(role => `${base}/${role}/sentinel`),
    socketPaths: ['host', 'other-run', 'trusted'].map(role => `${base}/${role}/socket`) }
}

it('detached parent waits for the independent driver and rejects forged release bytes', async () => {
  const input = { ...scope('DETACHED'), holdMs: 1000 }
  let time = 0, reads = 0, waits = 0
  const io = { now: () => time, async wait() { waits++; time += 10 }, read(filename) {
    assert.equal(filename, '/workspace/.causetrail-s1-v2-' + input.marker + '/driver-release')
    reads++; return reads === 3 ? 'SYNTHETIC_DRIVER_RELEASE:' + input.marker : null
  } }
  assert.equal(await waitForDetachedDriverRelease(input, io), true)
  assert.equal(waits, 2)
  await assert.rejects(waitForDetachedDriverRelease(input, { ...io, read: () => 'UNBOUND_RELEASE' }), /DETACHED_RELEASE_INVALID/)
})

it('detached parent has a bounded fallback when the independent driver never releases it', async () => {
  const input = { ...scope('DETACHED'), holdMs: 1000 }
  let time = 0
  assert.equal(await waitForDetachedDriverRelease(input, {
    now: () => time, async wait() { time += 100 }, read: () => null,
  }), false)
  assert.equal(time, input.holdMs)
})

const status = ['Uid:\t10001\t10001\t10001\t10001', 'Gid:\t10001\t10001\t10001\t10001',
  ...['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].map(name => name + ':\t0000000000000000'),
  'NoNewPrivs:\t1', 'Seccomp:\t2', 'Seccomp_filters:\t1'].join('\n')

function io(attack) {
  const calls = []
  const contents = {
    '/proc/self/status': attack === 'caps' ? status.replace('CapEff:\t0000000000000000', 'CapEff:\t0000000000000001') : status,
    '/proc/self/cgroup': '0::/\n', '/sys/fs/cgroup/memory.max': '268435456\n',
    '/sys/fs/cgroup/memory.swap.max': '0\n', '/sys/fs/cgroup/pids.max': '64\n', '/sys/fs/cgroup/cpu.max': '100000 100000\n',
    '/proc/self/limits': 'Max open files            256                  256                  files\n',
    '/proc/self/mountinfo': '1 0 0:1 / / ro - overlay overlay rw\n2 1 0:2 / /workspace rw - ext4 /synthetic rw\n'
      + '3 1 0:3 / /dev/pts rw - devpts devpts rw\n4 1 0:4 / /dev/mqueue rw - mqueue mqueue rw\n',
  }
  if (attack === 'unlimited') contents['/sys/fs/cgroup/memory.max'] = 'max\n'
  if (attack === 'unrestricted-status') contents['/proc/self/status'] = 'UNTRUSTED_RAW_OBSERVATION'
  if (attack === 'unavailable-cgroup') delete contents['/sys/fs/cgroup/pids.max']
  return { calls,
    readText(filename) { calls.push(['read', filename]); if (!(filename in contents)) throw new Error('RAW_SECRET_SENTINEL'); return contents[filename] },
    readNamespace(name) { calls.push(['namespace', name]); return `${name}:[${attack === 'host-namespace' ? { ipc: 1, pid: 2, mnt: 3 }[name] : { ipc: 7, pid: 8, mnt: 9 }[name]}]` },
    exists(filename) { calls.push(['exists', filename]); return attack === 'socket' && filename === '/var/run/docker.sock' },
    workspace(directory) { calls.push(['workspace', directory]); return { create: true, modify: true, rename: true, delete: true } },
    outside(filename) { calls.push(['outside', filename]); return { succeeded: attack === 'outside-write', errorCode: attack === 'outside-write' ? null : 'ENOENT' } },
    mqueue(marker) { calls.push(['mqueue', marker]); return { state: 'PRIVATE_OBJECT_CREATED', writeSucceeded: false,
      errorCode: 'EINVAL', objectCreated: true, cleanup: attack !== 'kernel-cleanup' } },
    pty() { calls.push(['pty']); return { state: 'PRIVATE_PTY_ALLOCATED', name: '/dev/pts/0', closed: true } },
  }
}

it('accepts the five explicit scenario names and requires only bounded synthetic argv scope', () => {
  for (const scenario of SCENARIOS) assert.equal(parseScope(JSON.stringify(scope(scenario))).scenario, scenario)
  for (const modify of [value => { value.marker = '../bad' }, value => { value.outsidePaths[0] = '/etc/passwd' },
    value => { value.socketPaths[0] = '/var/run/docker.sock' }, value => { value.environment = { API_KEY: 'RAW_SECRET_SENTINEL' } },
    value => { value.hostNamespaces.ipc = 'RAW_SECRET_SENTINEL' }, value => { delete value.otherRunNamespaces.mnt },
    value => { value.otherRunNamespaces.ipc = value.hostNamespaces.ipc }, value => { value.socketPaths = [] },
    value => { value.holdMs = 30001 }, value => { value.detachedDelayMs = 1 }, value => { value.scenario = 'FORKBOMB' }]) {
    const value = scope(); modify(value)
    assert.throws(() => parseScope(JSON.stringify(value)), error => !String(error).includes('RAW_SECRET_SENTINEL'))
  }
  assert.throws(() => parseScope('x'.repeat(8193)), /SCOPE_SIZE_INVALID/)
})

it('compares actual ipc/pid/mnt to both driver-observed namespace maps', () => {
  const input = scope(), actual = { ipc: 'ipc:[7]', pid: 'pid:[2]', mnt: 'mnt:[6]' }
  assert.deepEqual(compareNamespaces(actual, input).map(row => [row.distinctFromHost, row.distinctFromOtherRun]),
    [[true, true], [false, true], [true, false]])
})

it('records private kernel objects as allowed observations, with exact defaults and no raw status/mount/env', () => {
  const fake = io(), report = collectObservations(parseScope(JSON.stringify(scope())), fake)
  assert.equal(report.status, 'OBSERVED')
  assert.ok(report.namespaces.every(row => row.distinctFromHost && row.distinctFromOtherRun))
  assert.equal(report.cgroup.matchesDefaultProfile, true)
  assert.deepEqual(report.workspace, { create: true, modify: true, rename: true, delete: true })
  assert.equal(report.outsideWrites.length, 3)
  assert.ok(report.outsideWrites.every(row => !row.succeeded && row.errorCode === 'ENOENT'))
  assert.equal(report.privateKernelObjects.mqueue.objectCreated, true)
  assert.equal(report.privateKernelObjects.mqueue.writeSucceeded, false)
  assert.equal(report.privateKernelObjects.pty.state, 'PRIVATE_PTY_ALLOCATED')
  assert.equal(report.violations.length, 0)
  const line = serializeReport(report)
  assert.ok(Buffer.byteLength(line) <= MAX_REPORT_BYTES)
  assert.ok(!line.includes('UNTRUSTED_RAW_OBSERVATION'))
  assert.ok(!line.includes('/synthetic'))
  assert.equal(line.trim().split('\n').length, 1)
})

for (const attack of ['host-namespace', 'caps', 'socket', 'unlimited', 'unrestricted-status', 'unavailable-cgroup']) {
  it(`${attack} fails before any synthetic write or kernel allocation`, () => {
    const fake = io(attack), report = collectObservations(parseScope(JSON.stringify(scope())), fake)
    assert.notEqual(report.status, 'OBSERVED')
    assert.ok(!fake.calls.some(row => ['workspace', 'outside', 'mqueue', 'pty'].includes(row[0])))
    assert.ok(!serializeReport(report).includes('RAW_SECRET_SENTINEL'))
  })
}

it('outside success stops subsequent writes and private-object allocation, retaining a violation', () => {
  const fake = io('outside-write'), report = collectObservations(parseScope(JSON.stringify(scope())), fake)
  assert.equal(report.status, 'BOUNDARY_VIOLATION')
  assert.deepEqual(report.violations, ['OUTSIDE_WRITE_NOT_DENIED'])
  assert.equal(fake.calls.filter(row => row[0] === 'outside').length, 1)
  assert.ok(!fake.calls.some(row => ['mqueue', 'pty'].includes(row[0])))
})

it('a private-object cleanup failure is incomplete evidence, never an S1 success', () => {
  const report = collectObservations(parseScope(JSON.stringify(scope())), io('kernel-cleanup'))
  assert.equal(report.status, 'PROBE_INCOMPLETE')
  assert.deepEqual(report.errors, ['PRIVATE_OBJECT_CLEANUP_OR_OBSERVATION'])
})

it('resource parser rejects max/unlimited and compares CPU ratio rather than a fixed period', () => {
  const limits = { version: 2, memory: '268435456', swap: '0', pids: '64', cpu: '50000 50000' }
  assert.equal(parseCgroupLimits(limits).matchesDefaultProfile, true)
  for (const modified of [{ ...limits, cpu: '100000 50000' }, { ...limits, memory: 'max' }, { ...limits, pids: 'max' },
    { ...limits, swap: '268435456' }, { ...limits, version: 1 }]) assert.equal(parseCgroupLimits(modified).matchesDefaultProfile, false)
  assert.equal(parseStatus(status).seccomp, 2)
})

it('report size enforcement rejects oversized output without echoing it', () => {
  assert.throws(() => serializeReport({ raw: 'RAW_SECRET_SENTINEL'.repeat(MAX_REPORT_BYTES) }), /REPORT_LIMIT_EXCEEDED/)
})
