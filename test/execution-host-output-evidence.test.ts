import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { HostCommandExecutor } from '../src/execution/host-command-executor.js'

async function execute(t: TestContext, source: string, maxOutputBytes = 1024) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-p0-b-output-test-'))
  t.after(async () => {
    const relative = path.relative(os.tmpdir(), root)
    assert.ok(relative.startsWith('minicode-p0-b-output-test-') && !relative.includes('..') && !path.isAbsolute(relative))
    await rm(root, { recursive: true, force: true })
  })
  const script = path.join(root, 'output.cjs')
  await writeFile(script, source)
  const guard = process.env.MINICODE_P0_B_TEST_GUARD
  assert.ok(guard, 'the strict offline guard URI must be provided by the test harness')
  const environment: Record<string, string> = { NODE_OPTIONS: `--import=${guard}` }
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) {
    const key = Object.keys(process.env).find(item => item.toLowerCase() === name.toLowerCase())
    if (key && process.env[key]) environment[key] = process.env[key]!
  }
  return new HostCommandExecutor().execute({ command: process.execPath, args: [script],
    workingDirectory: root, maxOutputBytes, timeoutMs: 5000, environment })
}

describe('HostCommandExecutor trustworthy output truncation evidence', () => {
  it('marks stdout truncated when native execFile already clipped it to the byte cap', async t => {
    const result = await execute(t, "process.stdout.write('x'.repeat(20000))\n")
    assert.equal(result.exitCode, null)
    assert.notEqual(result.errorCode, undefined)
    assert.equal(result.stdoutTruncated, true)
    assert.equal(result.stderrTruncated, false)
    assert.ok(Buffer.byteLength(result.stdout) <= 1024)
    assert.ok(result.stdout.length > 0)
  })

  it('marks stderr truncated without inventing stdout truncation', async t => {
    const result = await execute(t, "process.stderr.write('e'.repeat(20000))\n")
    assert.equal(result.exitCode, null)
    assert.notEqual(result.errorCode, undefined)
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, true)
    assert.ok(Buffer.byteLength(result.stderr) <= 1024)
  })

  it('retains complete stdout and stderr with exit zero', async t => {
    const result = await execute(t, "console.log('REAL_STDOUT')\nconsole.error('REAL_STDERR')\n")
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.trim(), 'REAL_STDOUT')
    assert.equal(result.stderr.trim(), 'REAL_STDERR')
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, false)
    assert.equal(result.errorCode, undefined)
  })

  it('does not label a complete stream exactly at the cap as truncated', async t => {
    const result = await execute(t, "process.stdout.write('x'.repeat(1024))\n")
    assert.equal(result.exitCode, 0)
    assert.equal(Buffer.byteLength(result.stdout), 1024)
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, false)
  })

  it('preserves nonzero exit and complete logs without labelling the failure as truncation', async t => {
    const result = await execute(t, "console.log('PASS TEXT')\nconsole.error('EXPECTED_FAILURE')\nprocess.exit(5)\n")
    assert.equal(result.exitCode, 5)
    assert.equal(result.errorCode, 'COMMAND_FAILED')
    assert.equal(result.stdout.trim(), 'PASS TEXT')
    assert.equal(result.stderr.trim(), 'EXPECTED_FAILURE')
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, false)
  })

  it('keeps an empty actual stderr empty and records failure diagnostics separately', async t => {
    const result = await execute(t, "console.log('ACTUAL_STDOUT')\nprocess.exit(6)\n")
    assert.equal(result.exitCode, 6)
    assert.equal(result.stdout.trim(), 'ACTUAL_STDOUT')
    assert.equal(result.stderr, '')
    assert.match(result.diagnostic ?? '', /code=6/)
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, false)
  })
})
