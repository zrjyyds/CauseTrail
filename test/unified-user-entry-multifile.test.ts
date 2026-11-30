/**
 * P1-2B multi-file candidate binding tests (PASS_OFFLINE).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { buildTrialTask, type UserRequestInput, type UserCodingTaskSpec } from '../src/multi-agent/unified-user-entry.js'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const input: UserRequestInput = {
  task: 'implement a two-module feature', supervisorModel: 'gpt-6.1-sol', executorModel: 'deepseek-v4-pro-0813',
  credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY',
}

test('1. multi-file manifest + initialFiles bind into TrialTask', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-mf-'))
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'index.ts'), "import { helper } from './helper'; export const compute = (): string => helper()")
    writeFileSync(join(dir, 'src', 'helper.ts'), "export const helper = (): string => '42'")
    const spec: UserCodingTaskSpec = { sourcePath: 'src/index.ts', runnerPath: 'test/run.mjs', runnerSha256: 'a'.repeat(64),
      manifest: ['src/index.ts', 'src/helper.ts'], initialFiles: { 'src/index.ts': 'A', 'src/helper.ts': 'B' } }
    const task = buildTrialTask(input, spec, dir)
    assert.deepEqual(task.manifest, ['src/helper.ts', 'src/index.ts'])
    assert.equal(task.initialFiles!['src/helper.ts'], "export const helper = (): string => '42'")
    assert.equal(task.sourcePath, 'src/index.ts')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('2. multi-file candidate digest is sorted + canonical (matches admission logic)', () => {
  const files = { 'src/helper.ts': 'B', 'src/index.ts': 'A' }
  const sorted = JSON.stringify(Object.keys(files).sort().map(k => [k, files[k as keyof typeof files]]))
  const a = digest(sorted)
  const files2 = { 'src/index.ts': 'A', 'src/helper.ts': 'B' }
  const sorted2 = JSON.stringify(Object.keys(files2).sort().map(k => [k, files2[k as keyof typeof files2]]))
  assert.equal(a, digest(sorted2)) // order-independent
})

test('3. single-file (TTL-compatible) buildTrialTask still works', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-sf-'))
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const x = 1')
    const spec: UserCodingTaskSpec = { sourcePath: 'src/index.ts', runnerPath: 'check.mjs', runnerSha256: 'b'.repeat(64) }
    const task = buildTrialTask(input, spec, dir)
    assert.equal(task.manifest, undefined)
    assert.equal(task.initialFiles, undefined)
    assert.equal(task.initialSource, 'export const x = 1')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
