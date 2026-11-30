import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { createTwoFilesPatch } from 'diff'
import type { ToolContext, ToolResult } from './tool.js'
import { isEnoentError } from './utils/errors.js'
import { atomicReplace } from './runtime/durable-state/local-io.js'
import { executeExactFileWrite } from './runtime/durable-state/workspace-side-effects.js'
import { currentPinnedCodingFiles } from './multi-agent/pinned-coding-files.js'

export function buildUnifiedDiff(
  filePath: string,
  before: string,
  after: string,
): string {
  if (before === after) {
    return `(no changes for ${filePath})`
  }

  const raw = createTwoFilesPatch(
    `a/${filePath}`,
    `b/${filePath}`,
    before,
    after,
    '',
    '',
    { context: 3 },
  )

  // Strip the leading separator line to keep output compact in TUI approval.
  const lines = raw.split('\n')
  if (lines[0]?.startsWith('===')) {
    return lines.slice(1).join('\n')
  }
  return raw
}

export async function loadExistingFile(targetPath: string): Promise<string> {
  try {
    return await readFile(targetPath, 'utf8')
  } catch (error) {
    if (isEnoentError(error)) {
      return ''
    }

    throw error
  }
}

export async function applyReviewedFileChange(
  context: ToolContext,
  filePath: string,
  targetPath: string,
  nextContent: string,
): Promise<ToolResult> {
  const pinned = currentPinnedCodingFiles()
  const previousContent = pinned ? pinned.read(targetPath) : await loadExistingFile(targetPath)
  if (previousContent === nextContent) {
    return {
      ok: true,
      output: `No changes needed for ${filePath}`,
    }
  }

  const diff = buildUnifiedDiff(filePath, previousContent, nextContent)
  await context.permissions?.ensureEdit(targetPath, diff)

  if (pinned) {
    pinned.write(targetPath, nextContent)
  } else if (context.side_effects !== undefined) {
    await executeExactFileWrite({
      store: context.side_effects.store,
      target_path: targetPath,
      logical_path: filePath,
      content: nextContent,
      workflow_id: context.side_effects.workflow_id,
      execution_attempt_id: context.side_effects.execution_attempt_id,
      fencing_epoch: context.side_effects.fencing_epoch,
      operation_id: context.side_effects.operation_id,
      tool_call_id: context.side_effects.tool_call_id,
      target_scope_ref: context.side_effects.target_scope_ref ?? filePath,
      logical_sequence: context.side_effects.logical_sequence,
      workspace_root: context.side_effects.workspace_root,
      workflow_store: context.side_effects.workflow_store,
      lease: context.side_effects.lease,
      workload_guard: context.side_effects.workload_guard,
    })
  } else {
    await mkdir(path.dirname(targetPath), { recursive: true })
    await atomicReplace(targetPath, nextContent)
  }

  return {
    ok: true,
    output: `Applied reviewed changes to ${filePath}`,
  }
}
