import path from 'node:path'
import { DockerSandboxExecutor } from './docker-sandbox-executor.js'
import { defaultDockerSandboxConfig } from './docker-command-builder.js'
import { HostCommandExecutor } from './host-command-executor.js'
import type { CommandExecutor, DockerCliRunner, DockerSandboxConfig } from './types.js'

export type CommandExecutorName = 'host' | 'docker'

export function selectCommandExecutorName(value = process.env.MINI_CODE_COMMAND_EXECUTOR ?? 'host'): CommandExecutorName {
  if (value === 'deepseek-windows-acl' || value === '@deepseek-ai/dsh-sandbox-windows-acl') {
    // The published backend grants the workspace's file objects, including external hardlink aliases.
    throw new Error('COMMAND_EXECUTOR_BLOCKED_S1: @deepseek-ai/dsh-sandbox-windows-acl@0.2.2-rc.1; no host fallback')
  }
  if (value === 'host' || value === '') return 'host'
  if (value === 'docker') return 'docker'
  throw new Error(`Unknown command executor: ${value}`)
}

export function createCommandExecutor(args: {
  name?: string
  /** Require a verified OS boundary; legacy host execution is never a substitute. */
  requireStrictWorkspaceWrite?: boolean
  runtimeRoot?: string
  dockerRunner?: DockerCliRunner
  linuxProfile?: DockerSandboxConfig['linuxProfile']
} = {}): CommandExecutor {
  const name = selectCommandExecutorName(args.name)
  if (args.linuxProfile && name !== 'docker') throw new Error('LINUX_DOCKER_PROFILE_REQUIRES_DOCKER_BACKEND')
  if (args.requireStrictWorkspaceWrite) {
    throw new Error(`COMMAND_EXECUTOR_STRICT_S1_UNAVAILABLE: ${name}`)
  }
  if (name === 'host') {
    return new HostCommandExecutor()
  }
  const runtimeRoot = args.runtimeRoot ?? path.resolve('..', 'outputs', 'phase-5-docker-sandbox', 'runtime')
  return new DockerSandboxExecutor({ ...defaultDockerSandboxConfig(runtimeRoot),
    ...(args.linuxProfile ? { linuxProfile: args.linuxProfile } : {}) }, args.dockerRunner)
}

export { DockerSandboxExecutor } from './docker-sandbox-executor.js'
export { HostCommandExecutor } from './host-command-executor.js'
export type * from './types.js'
