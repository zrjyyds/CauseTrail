import { appendFileSync } from 'node:fs'
import path from 'node:path'
import type { DockerCliResult, DockerCliRunner } from '../src/execution/types.js'

/** Synthetic Docker protocol only: this fixture never spawns Docker or a candidate. */
export function createStdioDockerFixture(eventFile: string, naturalExitCode?: number): DockerCliRunner {
  const imageId = 'sha256:' + 'a'.repeat(64), containerId = 'b'.repeat(64)
  let created: Record<string, unknown> | undefined, startedAt: string | undefined, finishedAt: string | undefined
  const result = (stdout = ''): DockerCliResult => ({ stdout, stderr: '', stdoutBytes: Buffer.byteLength(stdout), stderrBytes: 0,
    exitCode: 0, timedOut: false, stdoutTruncated: false, stderrTruncated: false, durationMs: 1 })
  return async (supplied, options) => {
    const args = supplied[0] === '--host' ? supplied.slice(2) : supplied
    appendFileSync(eventFile, JSON.stringify({ stage: args.slice(0, 2).join(':') }) + '\n')
    if (args[0] === 'context') return result(JSON.stringify('unix:///var/run/docker.sock'))
    if (args[0] === 'version') return result(JSON.stringify({ Os: 'linux' }))
    if (args[0] === 'info') return result(JSON.stringify(['name=seccomp,profile=builtin']))
    if (args[0] === 'image') return result(JSON.stringify([{ Id: imageId, Os: 'linux', Config: { Env: ['PATH=/usr/bin'], Volumes: null } }]))
    if (args[0] === 'create') {
      const get = (flag: string) => args[args.indexOf(flag) + 1]
      const mounts = args.flatMap((value, index) => value === '--mount' ? [args[index + 1]!] : []).map(value => {
        const parts = Object.fromEntries(value.split(',').map(part => part.split('=')))
        return { Type: parts.type, Source: parts.src, Destination: parts.dst, RW: parts.readonly === 'false' }
      })
      const workspacePath = mounts.find(mount => mount.Destination === '/workspace')!.Source!
      appendFileSync(eventFile, JSON.stringify({ stage: 'private-root', root: path.dirname(path.dirname(path.dirname(workspacePath))) }) + '\n')
      created = { Id: containerId, Image: imageId, Config: { User: get('--user'), WorkingDir: '/workspace',
        Entrypoint: [get('--entrypoint')], Cmd: args.slice(args.indexOf(imageId) + 1), Healthcheck: { Test: ['NONE'] },
        Env: args.flatMap((value, index) => value === '--env' ? [args[index + 1]!] : []) }, Mounts: mounts,
      HostConfig: { ReadonlyRootfs: true, Privileged: false, NetworkMode: 'none', IpcMode: 'none', PidMode: '', UTSMode: '', UsernsMode: '',
        CgroupnsMode: 'private', NanoCpus: 1e9, Memory: 268435456, MemorySwap: 268435456, PidsLimit: 64,
        Ulimits: [{ Name: 'nofile', Soft: 256, Hard: 256 }], Runtime: 'runc',
        MaskedPaths: ['/proc/acpi', '/proc/kcore', '/proc/keys', '/proc/latency_stats', '/proc/timer_list', '/proc/scsi', '/sys/firmware'],
        ReadonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
        CapDrop: ['ALL'], CapAdd: null, Tmpfs: null, SecurityOpt: ['no-new-privileges'] } }
      return result(containerId)
    }
    if (args[0] === 'container' && args[1] === 'inspect') return result(JSON.stringify([{ ...created,
      State: { Status: finishedAt ? 'exited' : startedAt ? 'running' : 'created', Running: Boolean(startedAt && !finishedAt),
        ExitCode: finishedAt ? naturalExitCode : 0, StartedAt: startedAt, FinishedAt: finishedAt } }]))
    if (args[0] === 'start') { startedAt = new Date().toISOString(); return result(containerId) }
    if (args[0] === 'wait') {
      if (naturalExitCode !== undefined) {
        finishedAt = new Date().toISOString()
        return result(String(naturalExitCode))
      }
      if (!options.signal?.aborted) await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
      return result('0')
    }
    if (args[0] === 'rm' || (args[0] === 'container' && args[1] === 'ls')) return result()
    throw new Error('STDIO_FIXTURE_UNEXPECTED_PROTOCOL')
  }
}
