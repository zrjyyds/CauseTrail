import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { codingV2Path } from '../src/multi-agent/coding-authorization-v2.js'
import { safePipeError } from '../src/multi-agent/windows-pipe-telemetry.js'

const source = readFileSync(new URL('../src/multi-agent/pinned-coding-files.ts', import.meta.url), 'utf8')
const tree = ts.createSourceFile('pins.ts', source, ts.ScriptTarget.Latest, true)
const declaration = tree.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'assertCodingReparseBoundary')!
assert.ok(declaration)
const compiled = ts.transpileModule(declaration.getText(tree).replace('export ', ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText
function check(execute: typeof execFileSync, platform = 'win32') {
  return runInNewContext(compiled + '; assertCodingReparseBoundary', {
    process: { platform, env: { TEMP: 'OFFLINE_TEMP', TMP: 'OFFLINE_TMP', PATH: 'UNTRUSTED_PATH', NODE_OPTIONS: 'UNTRUSTED_OPTIONS' } },
    path: path.win32, codingV2Path, execFileSync: execute,
  }) as (root: string, files: readonly string[]) => void
}

test('reparse checker supplies only the fixed minimum child environment and checks all original ancestors', () => {
  let calls = 0
  const execute = ((program: string, args: string[], options: any) => {
    calls++
    assert.equal(program, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    assert.deepEqual(JSON.parse(JSON.stringify(options.env)), {
      SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', TEMP: 'OFFLINE_TEMP', TMP: 'OFFLINE_TMP', PATH: 'C:\\Windows\\System32',
    })
    assert.deepEqual(JSON.parse(options.input), ['C:\\', 'C:\\Users', 'C:\\Users\\CONTRO~1', 'C:\\Users\\CONTRO~1\\workspace'])
    assert.equal(options.timeout, 5000)
    assert.equal(options.windowsHide, true)
    assert.ok(args.at(-1)?.includes('exit 9'))
    assert.ok(args.at(-1)?.includes('catch { exit 10 }'))
    return 'BOUNDARY_OK'
  }) as typeof execFileSync
  check(execute)('C:\\Users\\CONTRO~1', ['workspace'])
  assert.equal(calls, 1)
  assert.throws(() => check(execute)('C:\\Users', ['../outside']))
  assert.equal(calls, 1)
})

test('reparse detection, query failure, spawn failure, timeout and invalid output remain distinct and fail closed', () => {
  for (const [failure, expected] of [
    [{ status: 9 }, 'CODING_V2_WINDOWS_REPARSE_BOUNDARY_REJECTED'],
    [{ status: 10 }, 'CODING_V2_WINDOWS_REPARSE_CHECK_FAILED'],
    ...['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ENOBUFS'].map(code => [{ code }, 'CODING_V2_WINDOWS_REPARSE_CHECK_' + code]),
    [{ code: 'PRIVATE_VALUE', status: null }, 'CODING_V2_WINDOWS_REPARSE_CHECK_FAILED'],
  ] as const) {
    const error = Object.assign(new Error('PRIVATE_VALUE'), failure)
    const execute = (() => { throw error }) as typeof execFileSync
    assert.throws(() => check(execute)('C:\\Users', ['workspace']), (observed: Error) => {
      assert.equal(observed.message, expected)
      assert.equal(observed.cause, error)
      assert.equal(safePipeError(observed).errorCode, expected)
      assert.equal(safePipeError(new Error(expected + ':PRIVATE_VALUE')).errorCode, 'REDACTED_ERROR_CODE')
      return true
    })
  }
  assert.throws(() => check((() => 'UNEXPECTED') as unknown as typeof execFileSync)('C:\\Users', ['workspace']), /CODING_V2_WINDOWS_REPARSE_CHECK_FAILED/)
})

test('exact checker body initializes and runs read-only under a PATH-less fixed Node parent', { skip: process.platform !== 'win32' }, () => {
  const root = process.cwd()
  const relative = 'package.json'
  codingV2Path.parse(relative)
  const body = `const path=require('node:path'); const {execFileSync}=require('node:child_process');
    const codingV2Path={parse(value){if(value!==${JSON.stringify(relative)})throw Error('FIXED_READ_ONLY_FILE_REQUIRED')}};
    if(Object.keys(process.env).some(key=>key.toUpperCase()==='PATH'))throw Error('PARENT_PATH_WAS_NOT_REMOVED');
    ${compiled}
    assertCodingReparseBoundary(${JSON.stringify(root)},[${JSON.stringify(relative)}]); console.log('READ_ONLY_BOUNDARY_OK');`
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const payload = `eval(Buffer.from('${Buffer.from(body).toString('base64')}','base64').toString())`
  const script = `$ErrorActionPreference='Stop';$info=[Diagnostics.ProcessStartInfo]::new();$info.FileName=${quote(process.execPath)};
    $info.Arguments=${quote('-e "' + payload + '"')};$info.UseShellExecute=$false;$info.CreateNoWindow=$true;
    $info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true;$info.EnvironmentVariables.Clear();
    foreach($key in @('SystemRoot','WINDIR','TEMP','TMP')){$info.EnvironmentVariables[$key]=[Environment]::GetEnvironmentVariable($key)};
    $child=[Diagnostics.Process]::Start($info);[Console]::Out.Write($child.StandardOutput.ReadToEnd());
    [Console]::Error.Write($child.StandardError.ReadToEnd());$child.WaitForExit();$code=$child.ExitCode;$child.Dispose();exit $code`
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8', windowsHide: true, timeout: 10000,
    })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'READ_ONLY_BOUNDARY_OK')
})
