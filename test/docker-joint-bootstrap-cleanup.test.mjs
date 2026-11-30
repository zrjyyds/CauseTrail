import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { it } from 'node:test'

it('actual Bootstrap cleanup preserves primary errors and consumed claims while aggregating every cleanup failure', async () => {
  for (const scenario of ['PRIMARY_WITH_CLEANUP', 'CLEANUP_ONLY', 'PRECLAIM', 'CLEAN']) {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'causetrail-bootstrap-cleanup-'))
    const result = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.resolve('test/docker-joint-bootstrap-cleanup-process.ps1'),
        '-FixtureRoot', fixtureRoot, '-Scenario', scenario], { windowsHide: true, timeout: 20000 })
    const stderr = result.stderr?.toString('utf8') ?? ''
    await writeFile(path.join(fixtureRoot, 'stdout.raw'), result.stdout ?? '', { flag: 'wx' })
    await writeFile(path.join(fixtureRoot, 'stderr.raw'), result.stderr ?? '', { flag: 'wx' })
    await writeFile(path.join(fixtureRoot, 'RESULT.json'), JSON.stringify({ scenario, fixtureRoot, exitCode: result.status,
      signal: result.signal, stdoutBytes: result.stdout?.length ?? 0, stderrBytes: result.stderr?.length ?? 0,
      stdoutSha256: createHash('sha256').update(result.stdout ?? '').digest('hex'),
      stderrSha256: createHash('sha256').update(result.stderr ?? '').digest('hex'),
      scope: 'OFFLINE_TEMP_EXTRACTED_PRODUCTION_CATCH_FINALLY' }), { flag: 'wx' })
    if (process.env.CAUSETRAIL_BOOTSTRAP_CLEANUP_EVIDENCE_ROOT) {
      const archive = path.join(process.env.CAUSETRAIL_BOOTSTRAP_CLEANUP_EVIDENCE_ROOT, scenario)
      await mkdir(archive, { recursive: false })
      for (const name of await readdir(fixtureRoot)) await writeFile(path.join(archive, name), await readFile(path.join(fixtureRoot, name)), { flag: 'wx' })
    }
    assert.equal(result.status, scenario === 'CLEAN' ? 0 : 1, stderr)
    assert.deepEqual((await readFile(path.join(fixtureRoot, 'cleanup-attempts.raw'), 'utf8')).trim().split(/\r?\n/),
      ['HANDLE_ZERO', 'HANDLE_ONE', 'MUTEX_RELEASE', 'MUTEX_DISPOSE'])
    const files = await readdir(fixtureRoot)
    assert.equal(files.includes('installation.claim'), scenario !== 'PRECLAIM')
    if (scenario !== 'PRECLAIM') assert.equal(await readFile(path.join(fixtureRoot, 'installation.claim'), 'utf8'), 'CONSUMED_NO_RETRY')
    assert.equal(files.includes('failure.json'), scenario === 'PRIMARY_WITH_CLEANUP')
    if (scenario === 'PRIMARY_WITH_CLEANUP') {
      assert.equal(JSON.parse(await readFile(path.join(fixtureRoot, 'failure.json'), 'utf8')).firstError, 'INJECTED_PRIMARY_AFTER_CLAIM')
      assert.match(stderr, /BOOTSTRAP_STOP:INJECTED_PRIMARY_AFTER_CLAIM/)
    } else if (scenario === 'PRECLAIM') assert.match(stderr, /BOOTSTRAP_STOP:INJECTED_PRIMARY_BEFORE_CLAIM/)
    else if (scenario === 'CLEANUP_ONLY') assert.match(stderr, /BOOTSTRAP_STOP:BOOTSTRAP_CLEANUP_FAILED:.*INJECTED_HANDLE_ZERO/)
    assert.equal(files.includes('cleanup-failure.json'), scenario !== 'PRECLAIM' && scenario !== 'CLEAN')
    if (scenario !== 'CLEAN') {
      const aggregate = JSON.parse(stderr.split(/\r?\n/).find(line => line.startsWith('BOOTSTRAP_CLEANUP:')).slice('BOOTSTRAP_CLEANUP:'.length))
      assert.equal(aggregate.cleanupErrors.length, 4)
      assert.deepEqual(aggregate.cleanupErrors.map(item => item.stage), ['handle-dispose-0', 'handle-dispose-1', 'mutex-release', 'mutex-dispose'])
      assert.equal(aggregate.authorityPublished, false)
      if (scenario === 'PRIMARY_WITH_CLEANUP') assert.equal(aggregate.firstError, 'INJECTED_PRIMARY_AFTER_CLAIM')
      if (scenario === 'PRECLAIM') assert.equal(aggregate.firstError, 'INJECTED_PRIMARY_BEFORE_CLAIM')
    }
  }
})
