import { z } from 'zod'
import { createCommandExecutor } from '../execution/index.js'
import type { ToolDefinition } from '../tool.js'
import { resolveToolPath } from '../workspace.js'
import { assertRuntimeExecutionDispatch } from '../runtime/context/runtime-invocation-lifecycle.js'

// Claude Code separates "read-only shell commands" from mutating/runtime commands.
// We keep the same shape here so safe observability commands are easy to extend.
const READONLY_COMMANDS = new Set([
  'pwd',
  'ls',
  'find',
  'rg',
  'grep',
  'cat',
  'head',
  'tail',
  'wc',
  'sed',
  'echo',
  'df',
  'du',
  'free',
  'uname',
  'uptime',
  'whoami',
])

const DEVELOPMENT_COMMANDS = new Set([
  'git',
  'npm',
  'node',
  'python3',
  'pytest',
  'bash',
  'sh',
  'bun',
])

function isAllowedCommand(command: string): boolean {
  return READONLY_COMMANDS.has(command) || DEVELOPMENT_COMMANDS.has(command)
}

function isReadOnlyCommand(command: string): boolean {
  return READONLY_COMMANDS.has(command)
}

function classifyPolicyDeniedCommand(command: string, args: string[]): string | null {
  const normalized = command.toLowerCase()
  const normalizedArgs = args.map(arg => arg.toLowerCase())
  if (['sudo', 'su', 'runas'].includes(normalized)) {
    return `Administrator command is not allowed: ${command}`
  }
  if (['curl', 'wget', 'ssh', 'scp', 'sftp', 'ftp', 'nc', 'ncat', 'telnet'].includes(normalized)) {
    return `Network command is not allowed: ${command}`
  }
  if (normalized === 'npm') {
    const subcommand = normalizedArgs[0] ?? ''
    if (['install', 'i', 'add', 'link'].includes(subcommand)) {
      return `npm dependency installation is not allowed in this execution policy`
    }
    if (normalizedArgs.includes('-g') || normalizedArgs.includes('--global')) {
      return `global npm changes are not allowed in this execution policy`
    }
    if (subcommand === 'config' && ['set', 'delete', 'edit'].includes(normalizedArgs[1] ?? '')) {
      return `npm config mutation is not allowed in this execution policy`
    }
  }
  return null
}

type Input = {
  command: string
  args?: string[]
  cwd?: string
}

function splitCommandLine(commandLine: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaping = false

  for (const char of commandLine) {
    if (escaping) {
      current += char
      escaping = false
      continue
    }

    if (char === '\\') {
      escaping = true
      continue
    }

    if (quote) {
      if (char === quote) {
        quote = null
      } else {
        current += char
      }
      continue
    }

    if (char === '"' || char === "'") {
      quote = char
      continue
    }

    if (/\s/.test(char)) {
      if (current.length > 0) {
        parts.push(current)
        current = ''
      }
      continue
    }

    current += char
  }

  if (escaping) {
    current += '\\'
  }

  if (current.length > 0) {
    parts.push(current)
  }

  return parts
}

function normalizeCommandInput(input: Input): {
  command: string
  args: string[]
} {
  if ((input.args?.length ?? 0) > 0) {
    return {
      command: input.command.trim(),
      args: input.args ?? [],
    }
  }

  const trimmed = input.command.trim()
  if (!trimmed) {
    return { command: '', args: [] }
  }

  // Accept single-string invocations like "git status" from the model.
  const parsed = splitCommandLine(trimmed)
  const [command = '', ...args] = parsed
  return { command, args }
}

function looksLikeShellSnippet(command: string, args?: string[]): boolean {
  if ((args?.length ?? 0) > 0) {
    return false
  }

  return /[|&;<>()$`]/.test(command)
}

function isBackgroundShellSnippet(command: string, args?: string[]): boolean {
  if ((args?.length ?? 0) > 0) {
    return false
  }

  const trimmed = command.trim()
  return trimmed.endsWith('&') && !trimmed.endsWith('&&')
}

function stripTrailingBackgroundOperator(command: string): string {
  return command.trim().replace(/&\s*$/, '').trim()
}

export const runCommandTool: ToolDefinition<Input> = {
  name: 'run_command',
  description:
    'Run a common development command from an allowlist. For shell pipelines or variable expansion, pass the full snippet in command and mini-code will run it via bash -lc.',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      args: {
        type: 'array',
        items: { type: 'string' },
      },
      cwd: { type: 'string' },
    },
    required: ['command'],
  },
  schema: z.object({
    command: z.string(),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
  }),
  async run(input, context) {
    const effectiveCwd = input.cwd
      ? await resolveToolPath(context, input.cwd, 'list')
      : context.cwd

    const normalized = normalizeCommandInput(input)
    if (!normalized.command) {
      return {
        ok: false,
        output: 'Command not allowed: empty command',
      }
    }

    const useShell = looksLikeShellSnippet(input.command, input.args)
    const backgroundShell = isBackgroundShellSnippet(input.command, input.args)

    const knownCommand = isAllowedCommand(normalized.command)

    const command = useShell ? 'bash' : normalized.command
    const args = useShell
      ? ['-lc', backgroundShell ? stripTrailingBackgroundOperator(input.command) : input.command]
      : normalized.args

    const denied = classifyPolicyDeniedCommand(normalized.command, normalized.args)
    if (denied) {
      return {
        ok: false,
        output: `Command denied by execution policy: ${denied}`,
      }
    }

    const forcePromptReason =
      !useShell && !knownCommand
        ? `Unknown command '${normalized.command}' is not in the built-in read-only/development set`
        : undefined

    if (forcePromptReason) {
      await context.permissions?.ensureCommand(command, args, effectiveCwd, {
        forcePromptReason,
      })
    } else if (useShell || !isReadOnlyCommand(normalized.command)) {
      await context.permissions?.ensureCommand(command, args, effectiveCwd)
    }

    // No currently admitted backend proves strict S1, including caller-supplied executors.
    if (context.command_options?.requireStrictWorkspaceWrite) createCommandExecutor({
      name: context.command_options.backend, requireStrictWorkspaceWrite: true,
    })
    const commandOptions = context.command_options
    const executor = commandOptions?.executor ?? createCommandExecutor({ name: commandOptions?.backend,
      runtimeRoot: commandOptions?.runtimeRoot, linuxProfile: commandOptions?.linuxProfile })
    if (commandOptions?.linuxProfile && executor.backend !== 'docker') throw new Error('COMMAND_EXECUTOR_BACKEND_MISMATCH')
    assertRuntimeExecutionDispatch()
    if (commandOptions?.beforeDispatch && executor.backend !== 'host' && !executor.supportsDispatchGuard) {
      throw new Error('DISPATCH_GUARD_REQUIRES_HOST_BACKEND')
    }
    if (useShell && backgroundShell) {
      // Detached spawn bypasses the selected executor's token, environment and process ownership.
      return { ok: false, output: 'BACKGROUND_COMMAND_REQUIRES_SUPERVISED_EXECUTOR' }
    }
    const result = await executor.execute({
      beforeDispatch: context.command_options?.beforeDispatch,
      taskId: commandOptions?.taskId,
      runId: commandOptions?.runId,
      signal: commandOptions?.signal,
      command,
      args,
      workingDirectory: effectiveCwd,
      environment: context.command_options?.environment ?? process.env,
      timeoutMs: context.command_options?.timeoutMs,
      maxOutputBytes: context.command_options?.maxOutputBytes ?? 1024 * 1024,
      useShell,
      trace: context.observer,
      turnIndex: context.turnIndex,
    })
    context.observe_command_result?.(Object.freeze(result))

    if (result.errorCode) {
      return {
        ok: false,
        output: [
          `Command executor failed: ${result.errorCode}`,
          `exitCode=${result.exitCode ?? 'null'}`,
          result.signal ? `signal=${result.signal}` : '',
          `timedOut=${result.timedOut}`,
          result.stderr || result.stdout,
          result.diagnostic ?? '',
          `backend=${result.backend}`,
          result.containerName ? `container=${result.containerName}` : '',
          `cleanup=${result.cleanupStatus}`,
        ].filter(Boolean).join('\n'),
      }
    }

    return {
      ok: true,
      output: [result.stdout, result.stderr].filter(Boolean).join('\n').trim(),
    }
  },
}
