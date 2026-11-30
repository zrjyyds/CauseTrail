import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
const root = process.argv[2]
assert.ok(process.argv.length === 3 && path.isAbsolute(root))
const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const quote = value => "'" + value.replaceAll("'", "''") + "'"
const script = `$ErrorActionPreference='Stop';& ${quote(process.execPath)} ${quote(path.resolve('test/current-user-stdin-fixture.mjs'))};$childCode=$LASTEXITCODE;if($null -eq $childCode){exit 1};exit $childCode`
const captures = []
for (const [name, input, expected] of [['valid', 'INPUT_INTERFACE_TEST_ONLY\n', 0], ['rejected', 'REJECTED_TEST_ONLY\n', 73]]) {
  const child = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], input, timeout: 15000, maxBuffer: 1048576,
    env: { ...process.env, MINICODE_SUPERVISOR_API_KEY: '', MINICODE_EXECUTOR_API_KEY: '' } })
  for (const [stream, bytes] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    writeFileSync(path.join(root, 'stdin-' + name + '.' + stream + '.raw.log'), bytes ?? Buffer.alloc(0), { flag: 'wx' })
  }
  captures.push({ name, pid: child.pid, exitCode: child.status, signal: child.signal,
    error: child.error?.name ?? null, captureComplete: !child.error })
  assert.ok(!child.error && !child.signal)
  assert.equal(child.status, expected)
  if (expected === 0) assert.match(child.stdout.toString(), /INPUT_RECEIVED_NO_SIDE_EFFECTS/)
}
const result = { status: 'PASS_TEST_ONLY', scope: 'WINPS51_NATIVE_STDIN_EXIT_INTERFACE_ONLY', captures,
  claimConsumed: false, installed: false, modelsCalled: 0, executionPolicyChanged: false }
writeFileSync(path.join(root, 'STDIN_INTERFACE_VERIFICATION.json'), JSON.stringify(result, null, 2), { flag: 'wx' })
console.log(JSON.stringify(result))
