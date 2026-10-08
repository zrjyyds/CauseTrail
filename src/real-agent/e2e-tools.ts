import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { ToolRegistry, type ToolDefinition } from '../tool.js'
import { readFileTool } from '../tools/read-file.js'
import { writeFileTool } from '../tools/write-file.js'
import { runCommandTool } from '../tools/run-command.js'
import { HostCommandExecutor } from '../execution/host-command-executor.js'

export const E2E_SAFE_NODE_ARGS = ['-e', 'console.log(6 * 7)'] as const
const safeFile = z.enum(['input.txt', 'output.txt'])

/** Narrow scenario catalog; role and resource gates still run in ScopedToolRegistry. */
export function createRealE2ETools(workspace: string): ToolRegistry {
  const definitions: ToolDefinition<unknown>[] = []
  const checkedFile = async (name: string) => {
    const canonicalRoot = await realpath(workspace)
    if (canonicalRoot !== workspace) throw new Error('TOOL_POLICY_REJECTED')
    const stat = await lstat(path.join(workspace, name))
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new Error('TOOL_POLICY_REJECTED')
  }
  const readSchema = z.object({ path: safeFile }).strict()
  definitions.push({ ...readFileTool,
    inputSchema: z.toJSONSchema(readSchema), schema: readSchema,
    async run(raw, context) {
      const input = readSchema.parse(raw)
      // FileResourceScope already canonicalized delegated paths; only these basenames exist.
      await checkedFile(input.path)
      return readFileTool.run(input, { ...context, cwd: workspace })
    },
  })
  const writeSchema = z.object({ path: z.literal('output.txt'), content: z.string().max(1024) }).strict()
  definitions.push({ ...writeFileTool,
    inputSchema: z.toJSONSchema(writeSchema), schema: writeSchema,
    async run(raw, context) {
      const input = writeSchema.parse(raw)
      await checkedFile(input.path)
      return writeFileTool.run(input, { ...context, cwd: workspace })
    },
  })
  const shellSchema = z.object({ command: z.literal('node'),
    args: z.tuple([z.literal('-e'), z.literal('console.log(6 * 7)')]),
  }).strict()
  definitions.push({ ...runCommandTool,
    description: 'Run only node with args ["-e", "console.log(6 * 7)"]. No shell syntax or cwd override.',
    inputSchema: z.toJSONSchema(shellSchema), schema: shellSchema,
    async run(raw) {
      shellSchema.parse(raw)
      // Use the existing Host backend with a fixed executable and credential-free environment.
      const result = await new HostCommandExecutor().execute({
        command: process.execPath, args: [...E2E_SAFE_NODE_ARGS], workingDirectory: workspace,
        environment: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
        timeoutMs: 5000, maxOutputBytes: 1024, useShell: false,
      })
      return { ok: result.exitCode === 0 && !result.errorCode, output: result.stdout.trim() }
    },
  })
  return new ToolRegistry(definitions)
}
