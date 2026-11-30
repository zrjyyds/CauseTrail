import { AsyncLocalStorage } from 'node:async_hooks'
import { closeSync, fstatSync, ftruncateSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { codingSha256 } from './coding-execution-evidence.js'
import { codingV2Path } from './coding-authorization-v2.js'

type Pin = { fd: number; dev: bigint; ino: bigint; writable: boolean }
export type PinnedCodingFiles = Readonly<{
  assertAdmission?: () => void
  read: (target: string) => string
  write: (target: string, content: string) => void
  close: () => void
}>
const active = new AsyncLocalStorage<PinnedCodingFiles>()
export function currentPinnedCodingFiles(): PinnedCodingFiles | undefined { return active.getStore() }
export function withPinnedCodingFiles<T>(pins: PinnedCodingFiles, callback: () => Promise<T>): Promise<T> { return active.run(pins, callback) }

export function assertCodingReparseBoundary(root: string, files: readonly string[]): void {
  if (process.platform !== 'win32') return
  const paths = new Set<string>()
  for (const file of files) {
    codingV2Path.parse(file)
    const target = path.join(root, ...file.split('/'))
    let cursor = path.parse(target).root
    paths.add(cursor)
    for (const part of target.slice(cursor.length).split(path.sep)) { cursor = path.join(cursor, part); paths.add(cursor) }
  }
  const script = '$ErrorActionPreference="Stop"; [Console]::InputEncoding=[Text.UTF8Encoding]::new($false); try { $paths=[Console]::In.ReadToEnd() | ConvertFrom-Json; foreach($p in $paths){ if((Get-Item -Force -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint){exit 9} }; [Console]::Out.Write("BOUNDARY_OK") } catch { exit 10 }'
  try {
    const output = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { input: JSON.stringify([...paths]),
        env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: 'C:\\Windows\\System32' },
        encoding: 'utf8', timeout: 5000, maxBuffer: 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    if (output !== 'BOUNDARY_OK') throw new Error('BAD_BOUNDARY')
  } catch (error) {
    const failure = error as { code?: unknown; status?: unknown }
    const code = typeof failure?.code === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ENOBUFS'].includes(failure.code)
      ? 'CODING_V2_WINDOWS_REPARSE_CHECK_' + failure.code : failure?.status === 9
        ? 'CODING_V2_WINDOWS_REPARSE_BOUNDARY_REJECTED' : 'CODING_V2_WINDOWS_REPARSE_CHECK_FAILED'
    throw new Error(code, { cause: error })
  }
}

/** Existing files only; descriptor writes never follow a later substituted path.
 * Host-owned setup may inspect baseline content. These handles must never reach an Executor.
 * This is not a cross-user OS sandbox or support for adversarial hard-link creation. */
export function pinCodingFiles(root: string, files: readonly Readonly<{ path: string; access: 'READ' | 'WRITE'; sha256: string }>[], maxBytes: number): PinnedCodingFiles {
  const pins = new Map<string, Pin>()
  let closed = false
  const assertPath = (target: string) => {
    let cursor = path.parse(target).root
    for (const part of target.slice(cursor.length).split(path.sep)) {
      cursor = path.join(cursor, part)
      const info = lstatSync(cursor)
      if (info.isSymbolicLink() || realpathSync(cursor) !== cursor) throw new Error('CODING_V2_PATH_REDIRECTED')
    }
  }
  const get = (target: string) => {
    if (closed) throw new Error('CODING_V2_HANDLES_CLOSED')
    const pin = pins.get(target)
    if (!pin) throw new Error('CODING_V2_PINNED_FILE_REQUIRED')
    assertPath(target)
    const named = lstatSync(target, { bigint: true }), held = fstatSync(pin.fd, { bigint: true })
    if (!named.isFile() || named.nlink !== 1n || held.nlink !== 1n || named.dev !== pin.dev || named.ino !== pin.ino
      || held.dev !== pin.dev || held.ino !== pin.ino) throw new Error('CODING_V2_FILE_IDENTITY_CHANGED')
    return pin
  }
  const read = (target: string) => {
    const pin = get(target), size = fstatSync(pin.fd).size
    if (size > maxBytes) throw new Error('CODING_V2_FILE_SIZE')
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const count = readSync(pin.fd, bytes, offset, size - offset, offset)
      if (!count) throw new Error('CODING_V2_READ_INCOMPLETE')
      offset += count
    }
    const content = bytes.toString('utf8')
    if (!Buffer.from(content).equals(bytes)) throw new Error('CODING_V2_UTF8_REQUIRED')
    return content
  }
  const close = () => { if (!closed) { closed = true; for (const pin of pins.values()) closeSync(pin.fd) } }
  try {
    for (const file of files) {
      codingV2Path.parse(file.path)
      const target = path.join(root, ...file.path.split('/'))
      assertPath(target)
      const named = lstatSync(target, { bigint: true })
      if (!named.isFile() || named.nlink !== 1n) throw new Error('CODING_V2_REGULAR_FILE_REQUIRED')
      const fd = openSync(target, file.access === 'WRITE' ? 'r+' : 'r')
      pins.set(target, { fd, dev: named.dev, ino: named.ino, writable: file.access === 'WRITE' })
      if (codingSha256(read(target)) !== file.sha256) throw new Error('CODING_V2_BASELINE_CHANGED')
    }
    return Object.freeze({ read, close, write(target: string, content: string) {
      const pin = get(target), bytes = Buffer.from(content)
      if (!pin.writable || bytes.length > maxBytes) throw new Error('CODING_V2_WRITE_NOT_GRANTED')
      let offset = 0
      while (offset < bytes.length) {
        const count = writeSync(pin.fd, bytes, offset, bytes.length - offset, offset)
        if (!count) throw new Error('CODING_V2_WRITE_INCOMPLETE')
        offset += count
      }
      ftruncateSync(pin.fd, bytes.length); fsyncSync(pin.fd)
    } })
  } catch (error) { close(); throw error }
}
