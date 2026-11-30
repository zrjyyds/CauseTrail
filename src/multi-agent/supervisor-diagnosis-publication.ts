import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { referenceHash } from '../web/diagnostic-reference-input.js'

const run = promisify(execFile)
const moveWithoutReplace = Buffer.from(`$ErrorActionPreference = 'Stop'
try { [IO.File]::Move($env:CAUSETRAIL_PUBLISH_SOURCE, $env:CAUSETRAIL_PUBLISH_TARGET) }
catch {
  $errorCode = $_.Exception.GetBaseException().HResult -band 65535
  if ($errorCode -eq 80 -or $errorCode -eq 183) { exit 17 }
  exit 1
}`, 'utf16le').toString('base64')
const readDigest = `const fs=require('node:fs'),crypto=require('node:crypto');
const file=process.argv[1];
if(!fs.lstatSync(file).isFile())process.exit(1);
process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));`

export async function publishRagDiagnosisBytes(directory: string, name: string, bytes: Buffer) {
  if (!/^[a-z][a-z0-9.-]*$/.test(name)) throw new Error('DIAGNOSIS_EVIDENCE_NAME_REJECTED')
  const temporary = path.resolve(directory, `.partial-${randomUUID()}.pending`)
  const target = path.resolve(directory, name)
  const handle = await open(temporary, 'wx')
  try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
  const env = { SystemRoot: process.env.SystemRoot }
  if (process.platform === 'win32') {
    if (!env.SystemRoot) throw new Error('DIAGNOSIS_WINDOWS_PUBLISHER_UNAVAILABLE')
    const powershell = path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    try {
      await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', moveWithoutReplace], {
        windowsHide: true, timeout: 10000, env: { ...env,
          CAUSETRAIL_PUBLISH_SOURCE: path.toNamespacedPath(temporary), CAUSETRAIL_PUBLISH_TARGET: path.toNamespacedPath(target) },
      })
    } catch (error) {
      if ((error as { code?: unknown }).code === 17) throw Object.assign(new Error('DIAGNOSIS_EVIDENCE_ALREADY_EXISTS'), { code: 'EEXIST' })
      throw new Error('DIAGNOSIS_EVIDENCE_MOVE_FAILED', { cause: error })
    }
  } else {
    await link(temporary, target)
  }
  const sha256 = referenceHash(bytes)
  const readback = await run(process.execPath, ['-e', readDigest, target], { windowsHide: true, timeout: 10000, env })
  if (readback.stdout !== sha256) throw new Error('DIAGNOSIS_EVIDENCE_READBACK_REJECTED')
  if (process.platform !== 'win32') await unlink(temporary)
  return sha256
}
