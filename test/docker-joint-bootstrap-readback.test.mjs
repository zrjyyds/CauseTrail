import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { it } from 'node:test'

it('independent Bootstrap reader parses as function-only and queries actual Scheduler without activation or custody/state access', async () => {
  const sourcePath = path.resolve('scripts/Read-DockerJointBootstrap.review.ps1')
  const source = await readFile(sourcePath, 'utf8')
  const script = `$ErrorActionPreference='Stop';$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile('${sourcePath}',[ref]$tokens,[ref]$errors);if($errors.Count){throw $errors[0].Message};if($ast.EndBlock.Statements.Count -ne 1 -or $ast.EndBlock.Statements[0] -isnot [Management.Automation.Language.FunctionDefinitionAst]){throw 'TOP_LEVEL_EXECUTION_REJECTED'};[Console]::WriteLine('PARSED_FUNCTION_ONLY_NO_EXECUTION')`
  const result = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /PARSED_FUNCTION_ONLY_NO_EXECUTION/)
  for (const required of ['S-1-5-21-4275230604-61085315-700931950-1032', "New-Object -ComObject 'Schedule.Service'",
    "$folder.GetTask('DockerJointAdmissionV1')", '$task.Xml', '$task.GetSecurityDescriptor(7)',
    'revocationMigrationSha256', 'actualEdPublicKeySha256', '[IO.FileMode]::CreateNew', '$stream.Flush($true)',
    'BOOTSTRAP_INDEPENDENT_READBACK_ALREADY_EXISTS', "authorityPublished=$false", "actualTaskToken='NOT_VERIFIED_UNTIL_AUTHORIZED_ACTIVATION'"]) {
    assert.ok(source.includes(required), required)
  }
  assert.doesNotMatch(source, /Set-Acl|SetAccessRule|Remove-Item|RegisterTask|Start-ScheduledTask|\.Run\(|privateKeyPath|bootstrap\.claim|Join-Path[^\r\n]*'state'/)
})
