import { createHash } from 'node:crypto'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { readFileTool } from '../tools/read-file.js'
import type { ToolDefinition } from '../tool.js'

export class ReadonlyInputError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ReadonlyInputError' }
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Retaining the approved descriptor prevents path replacement from redirecting reads. */
export class PinnedReadonlyInput {
  private constructor(readonly filename: string, readonly expectedDigest: string,
    private readonly handle: FileHandle, private readonly identity: Readonly<{ dev: bigint; ino: bigint }>) {}

  static async create(filename: string, expectedDigest: string): Promise<PinnedReadonlyInput> {
    if (!path.isAbsolute(filename) || filename !== path.normalize(filename)
      || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new ReadonlyInputError('INPUT_PATH_OR_DIGEST_INVALID')
    const before = await lstat(filename, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink()) throw new ReadonlyInputError('INPUT_NOT_REGULAR_FILE')
    if (before.size > 1024n) throw new ReadonlyInputError('INPUT_TOO_LARGE')
    if (await realpath(filename) !== filename) throw new ReadonlyInputError('INPUT_NOT_CANONICAL')
    const handle = await open(filename, 'r')
    const input = new PinnedReadonlyInput(filename, expectedDigest, handle, before)
    try { await input.bytes(); return input } catch (error) { await handle.close(); throw error }
  }

  private async bytes(beforeRead?: () => void): Promise<Buffer> {
    const current = await lstat(this.filename, { bigint: true })
    const held = await this.handle.stat({ bigint: true })
    if (!current.isFile() || current.isSymbolicLink() || !held.isFile()
      || current.dev !== this.identity.dev || current.ino !== this.identity.ino
      || held.dev !== this.identity.dev || held.ino !== this.identity.ino
      || await realpath(this.filename) !== this.filename) throw new ReadonlyInputError('INPUT_IDENTITY_CHANGED')
    if (current.size > 1024n || held.size > 1024n) throw new ReadonlyInputError('INPUT_TOO_LARGE')
    const buffer = Buffer.alloc(1025)
    beforeRead?.()
    const { bytesRead } = await this.handle.read(buffer, 0, buffer.length, 0)
    const bytes = buffer.subarray(0, bytesRead)
    if (bytesRead > 1024) throw new ReadonlyInputError('INPUT_TOO_LARGE')
    if (hash(bytes) !== this.expectedDigest) throw new ReadonlyInputError('INPUT_DIGEST_CHANGED')
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw new ReadonlyInputError('INPUT_NOT_UTF8') }
    return bytes
  }

  tool(onRead: (digest: string) => void, beforeRead: () => void): ToolDefinition<unknown> {
    return { ...readFileTool, run: async (raw: unknown, context) => {
      const input = readFileTool.schema.parse(raw)
      if (path.resolve(context.cwd, input.path) !== this.filename || (input.offset ?? 0) !== 0
        || (input.limit !== undefined && input.limit < 1024)) throw new ReadonlyInputError('INPUT_ARGUMENTS_OUTSIDE_SCOPE')
      const bytes = await this.bytes(beforeRead)
      const content = bytes.toString('utf8')
      onRead(hash(bytes))
      return { ok: true, output: `FILE: ${this.filename}\nOFFSET: 0\nEND: ${content.length}\nTOTAL_CHARS: ${content.length}\nTRUNCATED: no\n${content}` }
    } }
  }

  close(): Promise<void> { return this.handle.close() }
}
