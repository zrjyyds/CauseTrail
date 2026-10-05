import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { BenchmarkManifest, VariantId } from './benchmark-types.js'
import { variantById } from './manifest.js'

const execFileAsync = promisify(execFile)

export type CommandResult = {
  stdout: string
  stderr: string
  code: number
}

function quoteCmdArgument(value: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) return value
  return '"' + value.replaceAll('"', '\\"') + '"'
}

function commandInvocation(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== 'win32' || !command.toLowerCase().endsWith('.cmd')) {
    return { command, args }
  }
  const commandLine = [command, ...args].map(quoteCmdArgument).join(' ')
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', commandLine],
  }
}

function commandName(name: 'npm' | 'node'): string {
  return process.platform === 'win32' && name === 'npm' ? 'npm.cmd' : name
}

export async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<CommandResult> {
  const invocation = commandInvocation(command, args)
  try {
    const result = await execFileAsync(invocation.command, invocation.args, {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    })
    return { stdout: result.stdout, stderr: result.stderr, code: 0 }
  } catch (error) {
    const typed = error as {
      stdout?: string
      stderr?: string
      code?: number
    }
    return {
      stdout: typed.stdout ?? '',
      stderr: typed.stderr ?? '',
      code: typeof typed.code === 'number' ? typed.code : 1,
    }
  }
}

export function assertSafeBenchmarkPath(
  candidate: string,
  benchmarkTempRoot: string,
  sourceRepoRoot: string,
  outputsRoot: string,
): string {
  const resolved = path.resolve(candidate)
  const tempRoot = path.resolve(benchmarkTempRoot)
  const sourceRoot = path.resolve(sourceRepoRoot)
  const evidenceRoot = path.resolve(outputsRoot)
  const relative = path.relative(tempRoot, resolved)
  const isInsideTemp = relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  if (!isInsideTemp) throw new Error('Benchmark path is outside the benchmark temp root')
  if (resolved === sourceRoot || resolved === evidenceRoot || path.parse(resolved).root === resolved) {
    throw new Error('Benchmark cleanup path is protected')
  }
  return resolved
}

export async function createBenchmarkTempRoot(prefix = 'minicode-reliability-benchmark-'): Promise<string> {
  return await fsMkdtemp(path.join(os.tmpdir(), prefix))
}

async function fsMkdtemp(prefix: string): Promise<string> {
  const { mkdtemp } = await import('node:fs/promises')
  return mkdtemp(prefix)
}

export async function verifyCommitExists(repoRoot: string, commit: string): Promise<void> {
  const result = await runCommand('git', ['cat-file', '-e', commit + '^{commit}'], repoRoot, 30000)
  if (result.code !== 0) throw new Error('Commit is not available: ' + commit)
}

export async function createDetachedWorktree(args: {
  repoRoot: string
  benchmarkTempRoot: string
  outputsRoot: string
  variant: VariantId
  manifest: BenchmarkManifest
}): Promise<{ path: string; commit: string }> {
  const variant = variantById(args.manifest, args.variant)
  await verifyCommitExists(args.repoRoot, variant.commit)
  const worktreePath = assertSafeBenchmarkPath(
    path.join(args.benchmarkTempRoot, args.variant.toLowerCase()),
    args.benchmarkTempRoot,
    args.repoRoot,
    args.outputsRoot,
  )
  await mkdir(path.dirname(worktreePath), { recursive: true })
  const result = await runCommand('git', ['worktree', 'add', '--detach', worktreePath, variant.commit], args.repoRoot, 60000)
  if (result.code !== 0) {
    throw new Error('Unable to create benchmark worktree: ' + result.stderr.trim())
  }
  const actual = await runCommand('git', ['rev-parse', 'HEAD'], worktreePath, 30000)
  if (actual.code !== 0 || actual.stdout.trim() !== variant.commit) {
    throw new Error('Benchmark worktree commit mismatch for ' + args.variant)
  }
  return { path: worktreePath, commit: actual.stdout.trim() }
}

export async function installDependencies(worktreePath: string, timeoutMs: number): Promise<CommandResult> {
  return runCommand(commandName('npm'), ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], worktreePath, timeoutMs)
}

export async function dependencyPreflight(worktreePath: string): Promise<{
  node_version: string
  npm_version: string
  package_json_digest: string
  lockfile_digest: string
}> {
  const node = await runCommand(commandName('node'), ['--version'], worktreePath, 30000)
  const npm = await runCommand(commandName('npm'), ['--version'], worktreePath, 30000)
  const packageDigest = await runCommand('git', ['hash-object', 'package.json'], worktreePath, 30000)
  const lockDigest = await runCommand('git', ['hash-object', 'package-lock.json'], worktreePath, 30000)
  if ([node, npm, packageDigest, lockDigest].some(result => result.code !== 0)) {
    throw new Error('Dependency preflight failed')
  }
  return {
    node_version: node.stdout.trim(),
    npm_version: npm.stdout.trim(),
    package_json_digest: packageDigest.stdout.trim(),
    lockfile_digest: lockDigest.stdout.trim(),
  }
}

export async function verifyWorktreeClean(worktreePath: string): Promise<boolean> {
  const result = await runCommand('git', ['status', '--short'], worktreePath, 30000)
  return result.code === 0 && result.stdout.trim() === ''
}

export async function removeDetachedWorktree(args: {
  repoRoot: string
  worktreePath: string
  benchmarkTempRoot: string
  outputsRoot: string
}): Promise<void> {
  const safePath = assertSafeBenchmarkPath(
    args.worktreePath,
    args.benchmarkTempRoot,
    args.repoRoot,
    args.outputsRoot,
  )
  const result = await runCommand('git', ['worktree', 'remove', '--force', safePath], args.repoRoot, 60000)
  if (result.code !== 0) {
    await rm(safePath, { recursive: true, force: true })
    await runCommand('git', ['worktree', 'prune'], args.repoRoot, 30000)
  }
}
