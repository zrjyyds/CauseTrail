/**
 * P1-2B generic TS validator defect tests (PASS_OFFLINE) — updated to the fixed API
 * (structured control-side behavior, not candidate stdout).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareGenericTSValidatorAssets, evaluateGenericTSCandidate, type GenericTSValidatorSpec, type GenericTSEvaluator } from '../src/multi-agent/generic-ts-validator.js'

const evaluator: GenericTSEvaluator = {
  compile: files => ({ ok: Object.values(files).every(s => s.length > 0), detail: '' }),
  execute: files => {
    const source = Object.values(files).join('\n')
    const match = source.match(/return\s+['"]([^'"]+)['"]/)
    const value = match ? match[1] : ''
    return { exitStatus: value ? 0 : 1, behavior: { answer: value } }
  },
}

const SPEC: GenericTSValidatorSpec = {
  candidateFiles: ['src/answer.ts', 'src/helper.ts'],
  trustedTestAssets: { 'test/harness.mjs': 'control-side' },
  compile: { program: 'node', args: ['--check'] },
  execute: { program: 'node', args: ['test/harness.mjs'] },
  expectedBehavior: { cases: [{ name: 'answer', expected: '42' }] },
}

test('1. correct candidate passes', () => {
  const v = evaluateGenericTSCandidate({ 'src/answer.ts': "export const a=()=>{return '42'}", 'src/helper.ts': 'x' }, SPEC, evaluator)
  assert.equal(v.verdict, 'PASS', JSON.stringify(v.failures))
})

test('2. wrong candidate fails', () => {
  const v = evaluateGenericTSCandidate({ 'src/answer.ts': "export const a=()=>{return '99'}", 'src/helper.ts': 'x' }, SPEC, evaluator)
  assert.equal(v.verdict, 'FAIL')
})

test('3. fake PASS not accepted', () => {
  const v = evaluateGenericTSCandidate({ 'src/answer.ts': "export const a=()=>{return 'PASS'}", 'src/helper.ts': 'x' }, SPEC, evaluator)
  assert.equal(v.verdict, 'FAIL')
})

test('4. missing file rejected', () => {
  const v = evaluateGenericTSCandidate({ 'src/answer.ts': "export const a=()=>{return '42'}" }, SPEC, evaluator)
  assert.equal(v.verdict, 'FAIL')
  assert.ok(v.failures.includes('MISSING_FILE:src/helper.ts'))
})

test('5. differential digest + empty test + escape rejected', () => {
  const a = evaluateGenericTSCandidate({ 'src/answer.ts': "export const a=()=>{return '42'}", 'src/helper.ts': 'x' }, SPEC, evaluator)
  const b = evaluateGenericTSCandidate({ 'src/answer.ts': "export const a=()=>{return '43'}", 'src/helper.ts': 'x' }, SPEC, evaluator)
  assert.notEqual(a.candidateDigest, b.candidateDigest)
  assert.throws(() => prepareGenericTSValidatorAssets({ ...SPEC, expectedBehavior: { cases: [] } }))
  assert.throws(() => prepareGenericTSValidatorAssets({ ...SPEC, candidateFiles: ['../x.ts', 'src/helper.ts'] }))
})

test('6. deep freeze + testDigest binding', () => {
  const a = prepareGenericTSValidatorAssets(SPEC)
  const b = prepareGenericTSValidatorAssets({ ...SPEC, execute: { program: 'node', args: ['--other'] } })
  assert.notEqual(a.testDigest, b.testDigest)
  assert.ok(Object.isFrozen(a.contract.execute.args))
  assert.throws(() => { (a.contract.execute.args as string[]).push('x') })
})
