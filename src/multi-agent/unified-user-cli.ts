/**
 * CauseTrail unified user-facing CLI (P1-2).
 *
 * Minimal, offline-first: `prepare` validates a user request deterministically (no
 * network, no credential read); `start` delegates to the existing formal entry; `query`
 * reads existing Task/Run/Attempt + Evidence. Never bypasses authorization.
 */
import process from 'node:process'
import { prepareUserRequest, startUserRequest, queryUserTask, type UserRequestInput, type UserRunLaunch } from './unified-user-entry.js'

type Command = 'prepare' | 'start' | 'query'

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined
}

function parseInput(args: string[]): UserRequestInput {
  const workspace = argValue(args, '--workspace')
  const githubUrl = argValue(args, '--github')
  const task = argValue(args, '--task') ?? ''
  const supervisorModel = argValue(args, '--supervisor') ?? ''
  const executorModel = argValue(args, '--executor') ?? ''
  const credentialRef = argValue(args, '--credential') ?? 'env:MINICODE_SUPERVISOR_API_KEY'
  const tokensRaw = argValue(args, '--budget-tokens')
  const durationRaw = argValue(args, '--budget-duration')
  return {
    workspace, githubUrl, task, supervisorModel, executorModel, credentialRef,
    budget: { tokens: tokensRaw ? Number(tokensRaw) : undefined, durationMs: durationRaw ? Number(durationRaw) : undefined },
  }
}

function parseLaunch(args: string[]): UserRunLaunch | undefined {
  const manifestPath = argValue(args, '--manifest')
  const manifestSha256 = argValue(args, '--manifest-sha256')
  const packagePath = argValue(args, '--controller-package')
  const packageSha256 = argValue(args, '--controller-package-sha256')
  const grantDirectory = argValue(args, '--grants')
  const bindingPath = argValue(args, '--launch-binding')
  const bindingSha256 = argValue(args, '--launch-binding-sha256')
  if (!manifestPath || !manifestSha256 || !packagePath || !packageSha256 || !grantDirectory || !bindingPath || !bindingSha256) return
  return { manifestPath, manifestSha256, packagePath, packageSha256, grantDirectory, bindingPath, bindingSha256 }
}

async function main(): Promise<void> {
  const [cmd = 'prepare', ...rest] = process.argv.slice(2) as (string | undefined)[]
  const args = rest.filter((a): a is string => typeof a === 'string')
  switch (cmd as Command) {
    case 'prepare': {
      const result = prepareUserRequest(parseInput(args))
      process.stdout.write(JSON.stringify(result) + '\n')
      process.exitCode = result.status === 'PREPARED' ? 0 : 1
      return
    }
    case 'start': {
      const result = await startUserRequest(parseInput(args), undefined, parseLaunch(args))
      process.stdout.write(JSON.stringify(result) + '\n')
      process.exitCode = result.code === 'FORMAL_GUARDIAN_EXITED' ? 0 : 1
      return
    }
    case 'query': {
      const observation = await queryUserTask(argValue(args, '--task-id'), argValue(args, '--run-id'), argValue(args, '--attempt-id'))
      process.stdout.write(JSON.stringify(observation ?? { status: 'NOT_OBSERVED' }) + '\n')
      return
    }
    default:
      process.stderr.write('usage: unified-user-cli <prepare|start|query> [--workspace <path>|--github <url>] --task <text> --supervisor <model> --executor <model> [--credential <ref>] [--budget-tokens N] [--budget-duration N]\n')
      process.exitCode = 2
  }
}

void main()
