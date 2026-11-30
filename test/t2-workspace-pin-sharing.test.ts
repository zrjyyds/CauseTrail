import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import { pinCodingFiles } from '../src/multi-agent/pinned-coding-files.js'

const supervisor = readFileSync(new URL('../scripts/t2-trusted-execution-supervisor.ps1', import.meta.url), 'utf8')
const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
function powershell(script: string) {
  return spawnSync(path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(
      "Set-StrictMode -Version Latest;$ErrorActionPreference='Stop';" + script + ';exit 0', 'utf16le').toString('base64')], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, 'System32'), TEMP: os.tmpdir(), TMP: os.tmpdir() },
    })
}
function fixture(run: (root: string, pins: ReturnType<typeof pinCodingFiles>) => void) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'minicode-pin-sharing-')))
  mkdirSync(path.join(root, 'input'))
  for (const file of ['check.mjs', 'fixed-input.json', 'input/calculator.mjs']) writeFileSync(path.join(root, file), file)
  const pins = pinCodingFiles(root, [{ path: 'input/calculator.mjs', access: 'WRITE', sha256: codingSha256('input/calculator.mjs') }], 4096)
  try { run(root, pins) } finally {
    pins.close()
    assert.equal(path.dirname(root), realpathSync(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('minicode-pin-sharing-'))
    rmSync(root, { recursive: true, force: true })
  }
}

test('WinPS51 Get-FileHash conflicts with a live Host WRITE pin', { skip: process.platform !== 'win32' }, () => {
  console.log('OFFLINE_PARENT_ENV', JSON.stringify({ node: process.version, pathPresent: process.env.PATH !== undefined,
    environmentKeys: Object.keys(process.env).filter(key => ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].includes(key)).sort() }))
  fixture((root, pins) => {
    const target = path.join(root, 'input/calculator.mjs')
    const result = powershell(`try { Get-FileHash -LiteralPath ${quote(target)} | Out-Null; exit 7 } catch {
      $errorRecord = $_; $cause = $_.Exception; while ($cause.InnerException) { $cause = $cause.InnerException };
      @{ category = [string]$errorRecord.CategoryInfo.Category; type = $cause.GetType().FullName; hresult = $cause.HResult } | ConvertTo-Json -Compress; exit 0 }`)
    assert.equal(result.status, 0, result.stderr)
    const error = JSON.parse(result.stdout.trim())
    assert.equal(error.category, 'ReadError')
    console.log('OFFLINE_GET_FILE_HASH_FAILURE', JSON.stringify(error))
    const exclusiveReader = powershell(`try { $stream=[IO.File]::Open(${quote(target)}, 'Open', 'Read', 'Read'); $stream.Dispose(); exit 7 } catch {
      $cause=$_.Exception; while ($cause.InnerException) { $cause=$cause.InnerException };
      @{ type=$cause.GetType().FullName; hresult=$cause.HResult } | ConvertTo-Json -Compress }`)
    assert.equal(exclusiveReader.status, 0, exclusiveReader.stderr)
    const sharingError = JSON.parse(exclusiveReader.stdout.trim())
    assert.equal(sharingError.type, 'System.IO.IOException')
    assert.equal(sharingError.hresult, -2147024864)
    console.log('OFFLINE_FILE_SHARE_READ_FAILURE', JSON.stringify(sharingError))
    assert.equal(pins.read(target), 'input/calculator.mjs')
    pins.close()
    const released = powershell(`(Get-FileHash -LiteralPath ${quote(target)}).Hash`)
    assert.equal(released.status, 0, released.stderr)
    assert.equal(released.stdout.trim(), codingSha256('input/calculator.mjs').toUpperCase())
  })
})

test('actual Supervisor workspace pin capture and final checks coexist with WRITE pins and reject changed content', { skip: process.platform !== 'win32' }, () => {
  const helperStart = supervisor.indexOf('function Get-WorkspaceFileSha256 {')
  const helperEnd = supervisor.indexOf('\nfunction ', helperStart + 1)
  assert.ok(helperStart >= 0 && helperEnd > helperStart)
  const captureStart = supervisor.indexOf("$workspacePins = @('check.mjs'")
  const captureEnd = supervisor.indexOf('$expectedWorkspaceContents =', captureStart)
  const verifyStart = supervisor.indexOf('foreach ($pinned in $workspacePins)')
  const verifyEnd = supervisor.indexOf('if ($candidate.ExitCode', verifyStart)
  assert.ok(captureStart > 0 && captureEnd > captureStart && verifyStart > captureEnd && verifyEnd > verifyStart)
  const helper = supervisor.slice(helperStart, helperEnd)
  const capture = supervisor.slice(captureStart, captureEnd)
  const verify = supervisor.slice(verifyStart, verifyEnd)
  fixture((root, pins) => {
    const target = path.join(root, 'input/calculator.mjs')
    const expected = codingSha256(pins.read(target)).toUpperCase()
    const result = powershell(helper + `\n$workspace=${quote(root)};` + capture + verify +
      `$workspacePins | ConvertTo-Json -Compress; if ((Get-WorkspaceFileSha256 ${quote(target)}) -cne ${quote(expected)}) { throw 'HASH_MISMATCH' };` +
      `$workspacePins[2].sha256='0' * 64; try { ${verify} throw 'MUTATION_ACCEPTED' } catch { if ($_.Exception.Message -cne 'POST_EXECUTION_WORKSPACE_PIN_REJECTED') { throw } };` +
      `$workspacePins[2].sha256=${quote(expected)}; $workspacePins[2].sddl='INVALID_SDDL'; try { ${verify} throw 'SDDL_ACCEPTED' } catch { if ($_.Exception.Message -cne 'POST_EXECUTION_WORKSPACE_PIN_REJECTED') { throw } }`)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout.trim())[2].sha256, expected)
    pins.write(target, 'changed')
    const changed = powershell(helper + `\nif ((Get-WorkspaceFileSha256 ${quote(target)}) -ceq ${quote(expected)}) { throw 'STALE_HASH' }`)
    assert.equal(changed.status, 0, changed.stderr)
    const verifyChanged = powershell(helper + `\n$workspacePins=${quote(result.stdout.trim())}|ConvertFrom-Json;` + verify)
    assert.notEqual(verifyChanged.status, 0)
    assert.match(verifyChanged.stderr, /POST_EXECUTION_WORKSPACE_PIN_REJECTED/)
    assert.equal(pins.read(target), 'changed')
    const missing = powershell(helper + `\nGet-WorkspaceFileSha256 ${quote(path.join(root, 'missing.mjs'))}`)
    assert.notEqual(missing.status, 0)
  })
})
