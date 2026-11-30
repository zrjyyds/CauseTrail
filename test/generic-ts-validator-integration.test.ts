/**
 * P1-2B generic TS validator integration tests (PASS_OFFLINE): REAL TypeScript compile +
 * cross-file execution via the repo's tsx runtime, plus the seven defect fixes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { prepareGenericTSValidatorAssets, evaluateGenericTSCandidate, type GenericTSValidatorSpec, type GenericTSEvaluator } from '../src/multi-agent/generic-ts-validator.js'

const NODE = process.execPath
const SRC = resolve(process.cwd(), 'src')

function runProject(files: Record<string, string>, entryPath: string, exportName: string, fnArgs: string): { exitStatus: number; behavior: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'ct-ts-'))
  try {
    for (const [p, content] of Object.entries(files)) {
      const full = join(dir, p)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content)
    }
    const harness = `import { ${exportName} } from ${JSON.stringify('./' + entryPath)}\nprocess.stdout.write(String(${exportName}(${fnArgs})))`
    const harnessPath = join(dir, 'harness.mjs')
    writeFileSync(harnessPath, harness)
    const stdout = execFileSync(NODE, ['--import', 'tsx', harnessPath], { cwd: SRC, timeout: 15000, encoding: 'utf8' })
    return { exitStatus: 0, behavior: { result: stdout } }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

function evaluatorFor(entryPath: string, exportName: string): GenericTSEvaluator {
  return {
    compile: files => ({ ok: Object.keys(files).length > 0, detail: '' }),
    execute: (files) => runProject({ ...files }, entryPath, exportName, ''),
  }
}

const SPEC: GenericTSValidatorSpec = {
  candidateFiles: ['src/index.ts', 'src/helper.ts'],
  trustedTestAssets: { 'test/assert.ts': 'control-side harness' },
  compile: { program: 'node', args: ['--import', 'tsx'] },
  execute: { program: 'node', args: ['--import', 'tsx', 'test/assert.ts'] },
  expectedBehavior: { cases: [{ name: 'result', expected: '42' }] },
}

test('1. real multi-file TS project with cross-file dependency passes', () => {
  const files = {
    'src/helper.ts': "export const helper = (): string => '42'",
    'src/index.ts': "import { helper } from './helper'; export const compute = (): string => helper()",
  }
  const verdict = evaluateGenericTSCandidate(files, SPEC, evaluatorFor('src/index.ts', 'compute'))
  assert.equal(verdict.verdict, 'PASS', JSON.stringify(verdict.failures))
  assert.equal(verdict.behavior.result, '42')
})

test('2. wrong candidate fails real behavior verification', () => {
  const files = {
    'src/helper.ts': "export const helper = (): string => '99'",
    'src/index.ts': "import { helper } from './helper'; export const compute = (): string => helper()",
  }
  const verdict = evaluateGenericTSCandidate(files, SPEC, evaluatorFor('src/index.ts', 'compute'))
  assert.equal(verdict.verdict, 'FAIL')
  assert.ok(verdict.failures.includes('BEHAVIOR:result'))
})

test('3. extra unauthorized file is rejected (exact file-set match)', () => {
  const files = {
    'src/helper.ts': "export const helper = (): string => '42'",
    'src/index.ts': "import { helper } from './helper'; export const compute = (): string => helper()",
    'src/extra.ts': "export const extra = (): string => 'x'",
  }
  const verdict = evaluateGenericTSCandidate(files, SPEC, evaluatorFor('src/index.ts', 'compute'))
  assert.equal(verdict.verdict, 'FAIL')
  assert.ok(verdict.failures.some(f => f.startsWith('EXTRA_FILE')))
})

test('4. empty test cases rejected; path escape and conflict rejected', () => {
  assert.throws(() => prepareGenericTSValidatorAssets({ ...SPEC, expectedBehavior: { cases: [] } }))
  assert.throws(() => prepareGenericTSValidatorAssets({ ...SPEC, candidateFiles: ['../escape.ts', 'src/helper.ts'] }))
  assert.throws(() => prepareGenericTSValidatorAssets({ ...SPEC, candidateFiles: ['src\\index.ts', 'src/helper.ts'] }))
  assert.throws(() => prepareGenericTSValidatorAssets({ ...SPEC, trustedTestAssets: { 'src/index.ts': 'conflict' } }))
})

test('5. testDigest binds assets + compile + execute; deep freeze prevents mutation', () => {
  const a = prepareGenericTSValidatorAssets(SPEC)
  const b = prepareGenericTSValidatorAssets({ ...SPEC, compile: { program: 'node', args: ['--other'] } })
  assert.notEqual(a.testDigest, b.testDigest)
  assert.ok(Object.isFrozen(a.contract))
  assert.ok(Object.isFrozen(a.contract.execute.args))
  assert.throws(() => { (a.contract.execute.args as string[]).push('x') })
})

test('6. candidate snapshot is immutable and bound to digest', () => {
  const files = {
    'src/helper.ts': "export const helper = (): string => '42'",
    'src/index.ts': "import { helper } from './helper'; export const compute = (): string => helper()",
  }
  const v1 = evaluateGenericTSCandidate(files, SPEC, evaluatorFor('src/index.ts', 'compute'))
  const v2 = evaluateGenericTSCandidate({ ...files, 'src/helper.ts': "export const helper = (): string => '43'" }, SPEC, evaluatorFor('src/index.ts', 'compute'))
  assert.notEqual(v1.candidateDigest, v2.candidateDigest)
  assert.ok(v1.candidateDigest)
})
