import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { DurableStateError } from './state.js'

export function isIoCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === code
}

// Extends the legacy atomicJson same-directory replacement pattern. Unique
// temp names and explicit file sync are required; legacy state semantics are not.
export async function atomicReplace(
  destination: string,
  text: string,
  beforeReplace?: () => Promise<void>,
): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(text, 'utf8')
      await file.sync()
    } finally { await file.close() }
    await beforeReplace?.()
    await rename(temporary, destination)
  } finally {
    await unlink(temporary).catch(error => { if (!isIoCode(error, 'ENOENT')) throw error })
  }
}

/**
 * Serializes BOTH fencing changes and commits, closing the check/rename race.
 * Local filesystem only. A stranded gate is never removed by a competing writer;
 * explicit operator reconciliation is required (no PID/clock liveness guessing).
 */
export async function withWriterGate<T>(directory: string, action: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true })
  const gatePath = path.join(directory, 'writer.lock')
  const gate = await open(gatePath, 'wx', 0o600).catch(error => {
    throw new DurableStateError(isIoCode(error, 'EEXIST') ? 'LEASE_ALREADY_HELD' : 'DURABLE_STATE_IO_FAILED')
  })
  try { return await action() }
  finally {
    await gate.close()
    await unlink(gatePath)
  }
}
