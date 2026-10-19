import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildUnifiedDiff } from '../file-review.js'
import type { CommandExecutionResult } from '../execution/types.js'
import type { ToolContext, ToolDefinition, ToolResult } from '../tool.js'
import { runCommandTool } from '../tools/run-command.js'
import { writeFileTool } from '../tools/write-file.js'
import { isCanonicalPathWithin } from '../runtime/permission/file-resource-scope.js'
import {
  currentCodingBinding,
  isCodingEvidenceAuthority,
  type CodingEvidenceAuthority,
} from './coding-execution-evidence.js'

export type CodingWorkspaceToolsOptions = Readonly<{
  workspaceRoot: string
  writableFiles: readonly string[]
  observedFiles: readonly string[]
  command: Readonly<{
    command: string
    args: readonly string[]
    cwd: '.'
    timeoutMs: number
    maxOutputBytes: number
    requiredFileSha256?: readonly Readonly<{ path: string; sha256: string }>[]
  }>
  authority: CodingEvidenceAuthority
  /** Explicit trusted preload configuration, for example the offline network guard. */
  nodeOptions?: string
  maxFileBytes?: number
  maxMutations?: number
  maxTestRuns?: number
}>

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function logicalPath(value: string): string {
  if (!value || path.isAbsolute(value) || /[\\:\u0000-\u001f\u007f]/.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('CODING_PATH_NOT_ALLOWED')
  }
  return value
}

function positiveInteger(value: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`CODING_${label}_INVALID`)
  }
  return value
}

/**
 * Narrow adapters over the existing reviewed write and command tools. The
 * caller supplies exact resources; no model input can enlarge these grants.
 */
export async function createCodingWorkspaceTools(options: CodingWorkspaceToolsOptions): Promise<{
  workspaceRoot: string
  definitions: readonly ToolDefinition<unknown>[]
}> {
  if (!isCodingEvidenceAuthority(options.authority)) throw new Error('CODING_TRUSTED_AUTHORITY_REQUIRED')
  const authority = options.authority
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const canonicalRoot = await realpath(workspaceRoot)
  const canonicalTemp = await realpath(os.tmpdir())
  if (canonicalRoot !== workspaceRoot || !(await lstat(workspaceRoot)).isDirectory()
    || !isCanonicalPathWithin(canonicalTemp, canonicalRoot) || canonicalRoot === canonicalTemp) {
    throw new Error('CODING_ISOLATED_TEMP_WORKSPACE_REQUIRED')
  }
  const maxFileBytes = positiveInteger(options.maxFileBytes ?? 65536, 1024 * 1024, 'FILE_LIMIT')
  const maxMutations = positiveInteger(options.maxMutations ?? 1, 16, 'MUTATION_LIMIT')
  const maxTestRuns = positiveInteger(options.maxTestRuns ?? 1, 16, 'TEST_LIMIT')
  const writable = new Set(options.writableFiles.map(logicalPath))
  const observed = [...new Set(options.observedFiles.map(logicalPath))]
  if (!writable.size || !observed.length || [...writable].some(file => !observed.includes(file))) {
    throw new Error('CODING_EXACT_FILE_GRANTS_REQUIRED')
  }
  const command = Object.freeze({ ...options.command, args: Object.freeze([...options.command.args]) })
  positiveInteger(command.timeoutMs, 30000, 'TIMEOUT')
  positiveInteger(command.maxOutputBytes, 1024 * 1024, 'OUTPUT_LIMIT')
  if (command.command !== process.execPath || command.cwd !== '.' || command.args.length !== 1) {
    throw new Error('CODING_EXACT_NODE_RUNNER_REQUIRED')
  }
  const runner = logicalPath(command.args[0])
  if (!/\.(mjs|cjs|js)$/.test(runner) || !observed.includes(runner) || writable.has(runner)) {
    throw new Error('CODING_IMMUTABLE_TEST_RUNNER_REQUIRED')
  }
  const assertRoot = async () => {
    if ((await lstat(workspaceRoot)).isSymbolicLink() || await realpath(workspaceRoot) !== canonicalRoot) {
      throw new Error('CODING_WORKSPACE_IDENTITY_CHANGED')
    }
  }
  const resolveFile = async (file: string) => {
    logicalPath(file)
    if (!observed.includes(file)) throw new Error('CODING_FILE_NOT_GRANTED')
    await assertRoot()
    let target = workspaceRoot
    for (const [index, component] of file.split('/').entries()) {
      target = path.join(target, component)
      const info = await lstat(target)
      if (info.isSymbolicLink() || (index === file.split('/').length - 1
        ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) {
        throw new Error('CODING_LINK_OR_FILE_TYPE_NOT_ALLOWED')
      }
    }
    if (!isCanonicalPathWithin(canonicalRoot, await realpath(target))) throw new Error('CODING_PATH_NOT_ALLOWED')
    return target
  }
  const snapshot = async (file: string) => {
    const bytes = await readFile(await resolveFile(file))
    if (bytes.length > maxFileBytes) throw new Error('CODING_FILE_LIMIT_EXCEEDED')
    const content = bytes.toString('utf8')
    if (!Buffer.from(content, 'utf8').equals(bytes)) throw new Error('CODING_UTF8_FILE_REQUIRED')
    return { sha256: sha256(bytes), content }
  }
  const snapshots = async () => Promise.all(observed.map(async file => ({ path: file, sha256: (await snapshot(file)).sha256 })))
  const initialSnapshots = await snapshots()
  const immutableFiles = initialSnapshots.filter(file => !writable.has(file.path))
  const assertImmutableFiles = async () => {
    for (const file of immutableFiles) {
      if ((await snapshot(file.path)).sha256 !== file.sha256) throw new Error('CODING_TEST_RESOURCE_CHANGED')
    }
  }
  const requiredCommandFiles = (command.requiredFileSha256 ?? []).map(file => ({ path: logicalPath(file.path), sha256: file.sha256 }))
  if (requiredCommandFiles.some(file => !observed.includes(file.path) || !/^[0-9a-f]{64}$/.test(file.sha256))) {
    throw new Error('CODING_COMMAND_FILE_IDENTITY_INVALID')
  }
  const assertCommandFiles = async () => {
    await assertImmutableFiles()
    for (const file of requiredCommandFiles) {
      if ((await snapshot(file.path)).sha256 !== file.sha256) throw new Error('CODING_COMMAND_SOURCE_VERSION_MISMATCH')
    }
  }
  const environment: Record<string, string> = {}
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) {
    const key = Object.keys(process.env).find(item => item.toLowerCase() === name.toLowerCase())
    if (key && process.env[key]) environment[key] = process.env[key]!
  }
  if (options.nodeOptions) environment.NODE_OPTIONS = options.nodeOptions
  let mutations = 0
  let tests = 0
  let busy = false
  let uncertain = false
  const begin = () => {
    const binding = currentCodingBinding()
    if (!binding) throw new Error('CODING_TRUSTED_BINDING_REQUIRED')
    if (busy) throw new Error('CODING_CONCURRENT_OPERATION_DENIED')
    if (uncertain) throw new Error('CODING_UNKNOWN_OUTCOME_REQUIRES_RECOVERY')
    busy = true
    return binding
  }
  const contextFor = (original: ToolContext): ToolContext => ({
    cwd: workspaceRoot,
    observer: original.observer,
    turnIndex: original.turnIndex,
    permissions: {
      ensurePathAccess: async target => {
        if (target === workspaceRoot) return assertRoot()
        const logical = path.relative(workspaceRoot, target).split(path.sep).join('/')
        if (await resolveFile(logical) !== target) throw new Error('CODING_PATH_NOT_ALLOWED')
      },
      ensureEdit: async target => {
        const logical = path.relative(workspaceRoot, target).split(path.sep).join('/')
        if (!writable.has(logical) || await resolveFile(logical) !== target) throw new Error('CODING_WRITE_NOT_GRANTED')
      },
      ensureCommand: async (executable, args, cwd) => {
        if (executable !== command.command || JSON.stringify(args) !== JSON.stringify(command.args)
          || cwd !== workspaceRoot) throw new Error('CODING_COMMAND_NOT_GRANTED')
        await assertCommandFiles()
        await snapshots()
      },
    },
  })
  const write: ToolDefinition<unknown> = {
    ...writeFileTool,
    async run(input, original) {
      const binding = begin()
      try {
        const parsed = writeFileTool.schema.parse(input)
        const file = logicalPath(parsed.path)
        if (!writable.has(file)) throw new Error('CODING_WRITE_NOT_GRANTED')
        if (Buffer.byteLength(parsed.content, 'utf8') > maxFileBytes) throw new Error('CODING_FILE_LIMIT_EXCEEDED')
        if (mutations >= maxMutations) throw new Error('CODING_MUTATION_LIMIT_EXCEEDED')
        await assertImmutableFiles()
        const before = await snapshot(file)
        const startedAt = new Date().toISOString()
        mutations++
        let result: ToolResult
        try { result = await writeFileTool.run(parsed, contextFor(original)) } catch (error) {
          uncertain = true
          let after: Awaited<ReturnType<typeof snapshot>> | undefined
          try { after = await snapshot(file) } catch { /* Preserve the unknown outcome without inventing a file state. */ }
          const record = authority.issue({ kind: 'FILE_CHANGE', binding, workspaceRoot,
            path: file, before, ...(after ? { after, diff: buildUnifiedDiff(file, before.content, after.content) } : {}),
            executionOutcome: 'UNKNOWN', startedAt, endedAt: new Date().toISOString() })
          return { ok: false, output: `CODING_WRITE_OUTCOME_UNKNOWN: ${error instanceof Error ? error.message : 'WRITE_FAILED'}`,
            codingEvidence: [record] }
        }
        let after: Awaited<ReturnType<typeof snapshot>>
        try { after = await snapshot(file) } catch {
          uncertain = true
          const record = authority.issue({ kind: 'FILE_CHANGE', binding, workspaceRoot,
            path: file, before, executionOutcome: 'UNKNOWN', startedAt, endedAt: new Date().toISOString() })
          return { ok: false, output: 'CODING_WRITE_OBSERVATION_UNKNOWN', codingEvidence: [record] }
        }
        const record = authority.issue({ kind: 'FILE_CHANGE', binding, workspaceRoot,
          path: file, before, after, diff: buildUnifiedDiff(file, before.content, after.content),
          executionOutcome: 'RETURNED', startedAt, endedAt: new Date().toISOString() })
        return { ...result, output: JSON.stringify({ codingEvidenceId: record.evidenceId, message: result.output }), codingEvidence: [record] }
      } finally { busy = false }
    },
  }
  const run: ToolDefinition<unknown> = {
    ...runCommandTool,
    async run(input, original) {
      const binding = begin()
      try {
        const parsed = runCommandTool.schema.parse(input)
        if (parsed.command !== command.command || JSON.stringify(parsed.args) !== JSON.stringify(command.args)
          || parsed.cwd !== '.') throw new Error('CODING_COMMAND_NOT_GRANTED')
        if (tests >= maxTestRuns) throw new Error('CODING_TEST_LIMIT_EXCEEDED')
        await assertCommandFiles()
        const filesBefore = await snapshots()
        const startedAt = new Date().toISOString()
        let execution: Readonly<CommandExecutionResult> | undefined
        tests++
        let result: ToolResult
        try {
          result = await runCommandTool.run(parsed, { ...contextFor(original),
            command_options: { backend: 'host', timeoutMs: command.timeoutMs,
              maxOutputBytes: command.maxOutputBytes, environment: Object.freeze(environment) },
            observe_command_result: observedResult => { execution = observedResult },
          })
        } catch (error) {
          uncertain = true
          result = { ok: false, output: `CODING_COMMAND_OUTCOME_UNKNOWN: ${error instanceof Error ? error.message : 'COMMAND_FAILED'}` }
        }
        const captured = execution as Readonly<CommandExecutionResult> | undefined
        if (!captured) {
          uncertain = true
        }
        let filesAfter: Awaited<ReturnType<typeof snapshots>> = []
        try { filesAfter = await snapshots() } catch { uncertain = true }
        const executionOutcome = captured && captured.exitCode !== null && !captured.timedOut && !uncertain ? 'RETURNED' : 'UNKNOWN'
        if (executionOutcome === 'UNKNOWN') uncertain = true
        const record = authority.issue({ kind: 'TEST_COMMAND', binding, workspaceRoot,
          command: command.command, args: [...command.args], cwd: workspaceRoot, exitCode: captured?.exitCode ?? null,
          signal: captured?.signal ?? null, stdout: captured?.stdout ?? '', stderr: captured?.stderr ?? '',
          ...(captured?.diagnostic ? { diagnostic: captured.diagnostic } : {}),
          stdoutSha256: sha256(captured?.stdout ?? ''), stderrSha256: sha256(captured?.stderr ?? ''),
          stdoutTruncated: captured?.stdoutTruncated ?? false, stderrTruncated: captured?.stderrTruncated ?? false,
          timedOut: captured?.timedOut ?? false, filesBefore, filesAfter, executionOutcome,
          startedAt, endedAt: new Date().toISOString() })
        return { ...result, ok: result.ok && executionOutcome === 'RETURNED',
          output: JSON.stringify({ codingEvidenceId: record.evidenceId, exitCode: captured?.exitCode ?? null,
            executionOutcome, message: result.output }), codingEvidence: [record] }
      } finally { busy = false }
    },
  }
  return Object.freeze({ workspaceRoot, definitions: Object.freeze([write, run]) })
}
